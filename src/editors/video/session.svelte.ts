// Main-thread side of the video editor: the compositor worker owns the preview canvas, the audio session the sound.
import * as Comlink from 'comlink';
import { toSrt } from '../../captions/cues';
import { muxSubtitles } from '../../converter/subtitles.svelte';
import { hub } from '../../engine';
import { familyFor } from '../../engine/video/fonts';
import { messageOf } from '../../engine/errors';
import type { VideoExportSettings } from '../../engine/video/export';
import type { FileItem } from '../../converter/files.svelte';
import { DEFAULT_OPTIONS } from '../../converter/options';
import { startJob } from '../../converter/run';
import {
  videoDuration,
  type AssetKind,
  type VideoAsset,
  type VideoProject,
} from '../../project/video';
import { newId } from '../../project/audio';
import type { ProjectFont } from '../../project/text';
import { soundOf } from '../../project/video-audio';
import type { VideoApi } from '../../workers/video.worker';
import { AudioSession } from '../audio/session.svelte';

export const PREVIEW_EDGE = 960;
const LOADING_AFTER = 150; // ms a frame may take before the preview counts as loading
const BROWSER_IMAGES = new Set(['jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg']);
let exportCounter = 0;

export class VideoSession {
  assets = $state.raw<ReadonlyMap<string, VideoAsset>>(new Map());
  preparing = $state<string | null>(null);
  error = $state<string | null>(null);
  loading = $state(false); // the preview is still decoding the frame at the playhead
  readonly audio = new AudioSession();
  readonly fontFiles = new Map<string, File>(); // by ProjectFont.id

  private worker: Worker;
  private api: Comlink.Remote<VideoApi>;
  private wanted: { project: VideoProject; time: number } | null = null;
  private rendering = false;
  private rendered: Promise<void> = Promise.resolve();

  constructor() {
    this.worker = new Worker(new URL('../../workers/video.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.api = Comlink.wrap<VideoApi>(this.worker);
    const channel = new MessageChannel();
    hub.listen(channel.port1);
    void this.api.attach(Comlink.transfer(channel.port2, [channel.port2]));
  }

  attachCanvas(canvas: HTMLCanvasElement): void {
    const offscreen = canvas.transferControlToOffscreen();
    void this.api.setCanvas(Comlink.transfer(offscreen, [offscreen]));
  }

  // Files the browser can't decode become an MP4, WAV or PNG first, so preview and export share one path.
  async add(item: FileItem): Promise<VideoAsset> {
    const known = this.assets.get(item.id);
    if (known) return known;
    const inspection = item.inspection!;
    const sniffed = inspection.sniffed.kind;
    const kind: AssetKind =
      sniffed === 'image'
        ? 'image'
        : sniffed === 'video' && (inspection.av?.video || !inspection.av)
          ? 'video'
          : 'audio';
    this.preparing = `Preparing ${item.file.name}…`;
    try {
      const file = await this.decodableFile(item, kind);
      const [asset] = await this.api.open([{ id: item.id, file, kind, name: item.file.name }]);
      if (asset!.hasAudio) await this.audio.open([{ id: item.id, file }], false);
      this.assets = new Map(this.assets).set(asset!.id, asset!);
      return asset!;
    } catch (error) {
      this.error = messageOf(error);
      throw error;
    } finally {
      this.preparing = null;
    }
  }

  private async decodableFile(item: FileItem, kind: AssetKind): Promise<File> {
    const av = item.inspection?.av;
    const fine =
      kind === 'image'
        ? BROWSER_IMAGES.has(item.inspection?.sniffed.format ?? '')
        : Boolean(
            av?.native &&
            (kind === 'audio' ? av.audio?.decodable : av.video?.decodable) &&
            (!av.audio || av.audio.decodable),
          );
    if (fine) return item.file;
    const targetId = kind === 'image' ? 'png' : kind === 'audio' ? 'wav' : 'mp4';
    const job = startJob({
      file: item.file,
      inspection: item.inspection!,
      targetId,
      options: { ...DEFAULT_OPTIONS, quality: 95, metadata: 'none' },
      threads: 1,
      onTask: () => {},
    });
    const output = await job.result;
    return new File([output.blob], output.name, { type: output.blob.type });
  }

  async addFont(file: File, taken: readonly string[], id = newId('font')): Promise<ProjectFont> {
    const family = familyFor(file.name, taken);
    await this.api.loadFont(family, await file.arrayBuffer());
    this.fontFiles.set(id, file);
    return { id, family, name: file.name };
  }

  async restoreFont(font: ProjectFont, file: File): Promise<void> {
    await this.api.loadFont(font.family, await file.arrayBuffer());
    this.fontFiles.set(font.id, file);
  }

  frameStart(assetId: string, time: number): Promise<number | null> {
    return this.api.frameStart(assetId, time);
  }

  snapshot(project: VideoProject, time: number): Promise<Blob> {
    return this.api.snapshot(project, time);
  }

  render(project: VideoProject, time: number): void {
    this.wanted = { project, time };
    if (!this.rendering) this.rendered = this.pump();
  }

  private async pump(): Promise<void> {
    if (this.rendering) return;
    this.rendering = true;
    try {
      while (this.wanted) {
        const { project, time } = this.wanted;
        this.wanted = null;
        const slow = setTimeout(() => (this.loading = true), LOADING_AFTER);
        try {
          await this.api.render(project, time, PREVIEW_EDGE);
        } finally {
          clearTimeout(slow);
        }
      }
    } catch (error) {
      this.error = messageOf(error);
    } finally {
      this.loading = false;
      this.rendering = false;
    }
  }

  // The colour drawn at fractions `x`, `y` of the preview, once any queued frame is on screen.
  async colourAt(x: number, y: number): Promise<string | null> {
    await this.rendered;
    return this.api.colourAt(x, y);
  }

  // Waits for the frame at `from` to be on screen, so sound never starts ahead of the picture, then resolves
  // true once sound is playing; frames follow the audio clock until `stop`. False when `cancelled` turned
  // true during the wait. `heard` is the project whose sound plays, when that differs from the one shown.
  async play(
    project: VideoProject,
    from: number,
    heard: VideoProject = project,
    cancelled: () => boolean = () => false,
  ): Promise<boolean> {
    this.render(project, from);
    await this.rendered;
    if (cancelled()) return false;
    const duration = videoDuration(project);
    const sound = soundOf(heard, this.assets);
    const ring = await this.audio.play(sound, from, duration);
    if (cancelled()) {
      this.audio.stop();
      return false;
    }
    this.api.play(project, from, ring, sound.sampleRate, PREVIEW_EDGE).catch((error: unknown) => {
      this.error = messageOf(error);
    });
    return true;
  }

  stop(): void {
    this.audio.stop();
    void this.api.stop();
  }

  // Soft captions are muxed in afterwards with FFmpeg, as mov_text in MP4 and WebVTT in WebM.
  // `copy` exports a cut-only edit by copying packets; the container may change to fit the source codecs.
  async export(
    project: VideoProject,
    settings: VideoExportSettings,
    copy: boolean,
    onJob: (jobId: string, stage: string) => void,
  ): Promise<{ bytes: Uint8Array; notes: string[]; container: 'mp4' | 'webm' }> {
    const jobId = `video-export-${++exportCounter}`;
    onJob(jobId, copy ? 'Copying' : 'Exporting');
    let result: { bytes: Uint8Array; notes: string[]; container: 'mp4' | 'webm' } | null = null;
    try {
      if (copy) result = await this.api.exportCopy(jobId, project, settings.container);
      if (!result) {
        if (copy) onJob(jobId, 'Exporting');
        const full = await this.api.export(jobId, project, settings);
        result = { ...full, container: settings.container };
        if (copy)
          result.notes = [
            'Re-encoded so the cuts land exactly where you put them, between key frames',
            ...result.notes,
          ];
      }
    } finally {
      hub.forget(jobId);
    }
    const { cues, track, language } = project.captions;
    if (!track || cues.length === 0) return result;
    onJob('', 'Adding subtitles');
    const { blob } = await muxSubtitles(
      {
        video: new Blob([result.bytes as Uint8Array<ArrayBuffer>]),
        format: result.container,
        existing: 0,
        duration: videoDuration(project),
        subtitles: new Blob([toSrt(cues)]),
        subtitleFormat: 'srt',
        language: language || null,
      },
      (task) => onJob(task.id, 'Adding subtitles'),
    );
    return { ...result, bytes: new Uint8Array(await blob.arrayBuffer()) };
  }

  close(): void {
    this.stop();
    this.audio.close();
    this.worker.terminate();
  }
}
