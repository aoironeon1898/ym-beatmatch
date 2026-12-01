// Fetch → decode → keep only what transitions need (design §5 memory notes).
// Full decodes (~90 MB for a 4-min stereo track) are done one at a time and dropped
// right after the intro/outro slices and the reference PCM are cut out.
import {
  contentBounds,
  decimationFactor,
  toMonoDecimated,
} from '../analysis/preprocess';
import { IPC, type FetchResult, type TrackAnalysis } from '../types';

import type { AnalyzeInput } from '../analysis/analyze';
import type { Reference } from '../analysis/correlate';

export interface TrackSlice {
  /** stereo PCM at ctx rate */
  buffer: AudioBuffer;
  /** media time of buffer sample 0 [s] */
  start: number;
  /** decimated mono reference for clock locking */
  ref: Reference;
}

export interface TrackAudio {
  videoId: string;
  itag: number;
  /** duration of the decoded audio [s] */
  durationSec: number;
  loudnessDb: number | null;
  contentStart: number;
  contentEnd: number;
  intro: TrackSlice;
  outro: TrackSlice;
  /** BPM / beat analysis (null if it failed) */
  analysis: TrackAnalysis | null;
}

export interface SliceLengths {
  /** seconds from 0 kept for the intro */
  introSec: number;
  /** seconds before the end kept for the outro */
  outroSec: number;
}

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

export class TrackStore {
  private readonly tracks = new Map<string, Promise<TrackAudio | null>>();
  private decodeChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ctx: AudioContext,
    private readonly invoke: Invoke,
    private readonly lengths: () => SliceLengths,
    private readonly log: (entry: Record<string, unknown>) => void,
    private readonly analyze: (input: AnalyzeInput) => Promise<TrackAnalysis>,
    private readonly maxTracks = 3,
  ) {}

  ensure(videoId: string): Promise<TrackAudio | null> {
    const existing = this.tracks.get(videoId);
    if (existing) return existing;
    const job = this.load(videoId);
    this.tracks.set(videoId, job);
    // forget failures so a later attempt can retry
    job
      .then((t) => {
        if (!t) this.tracks.delete(videoId);
      })
      .catch(() => this.tracks.delete(videoId));
    this.evict();
    return job;
  }

  peek(videoId: string) {
    return this.tracks.get(videoId) ?? null;
  }

  /** Keep only the given ids (current / next). */
  retainOnly(ids: (string | null)[]) {
    for (const id of [...this.tracks.keys()])
      if (!ids.includes(id)) this.tracks.delete(id);
  }

  clear() {
    this.tracks.clear();
  }

  private evict() {
    while (this.tracks.size > this.maxTracks) {
      const oldest = this.tracks.keys().next().value;
      if (oldest === undefined) break;
      this.tracks.delete(oldest);
    }
  }

  private async load(videoId: string): Promise<TrackAudio | null> {
    const result = (await this.invoke(IPC.fetchAudio, videoId)) as FetchResult;
    if (!result.ok) {
      this.log({ kind: 'track', videoId, ok: false, reason: result.reason });
      return null;
    }
    // serialize decodes to bound peak memory
    const run = this.decodeChain.then(() => this.decode(videoId, result));
    this.decodeChain = run.catch(() => {});
    let decoded: { track: TrackAudio; mono: Float32Array; rate: number };
    try {
      decoded = await run;
    } catch (error) {
      this.log({
        kind: 'track',
        videoId,
        ok: false,
        reason: 'decode',
        error: String(error),
      });
      return null;
    }
    decoded.track.analysis = await this.analysisFor(
      decoded.track,
      decoded.mono,
      decoded.rate,
    );
    return decoded.track;
  }

  /** Cached analysis if present (same source format), else analyse in the worker and cache. */
  private async analysisFor(
    track: TrackAudio,
    mono: Float32Array,
    rate: number,
  ) {
    const t0 = performance.now();
    try {
      const cached = (await this.invoke(
        IPC.cacheGet,
        track.videoId,
      )) as TrackAnalysis | null;
      if (cached && cached.sourceItag === track.itag) {
        this.logAnalysis(cached, true, performance.now() - t0);
        return cached;
      }
      const analysis = await this.analyze({
        videoId: track.videoId,
        sourceItag: track.itag,
        mono,
        rate,
      });
      await this.invoke(IPC.cachePut, analysis);
      this.logAnalysis(analysis, false, performance.now() - t0);
      return analysis;
    } catch (error) {
      this.log({
        kind: 'analysis',
        videoId: track.videoId,
        ok: false,
        error: String(error),
      });
      return null;
    }
  }

  private logAnalysis(a: TrackAnalysis, cached: boolean, ms: number) {
    const grid = (g: TrackAnalysis['intro']) =>
      g && {
        bpm: +g.bpm.toFixed(3),
        conf: +g.confidence.toFixed(2),
        residualMs: +g.fitResidualMs.toFixed(2),
        beats: g.beats.length,
      };
    this.log({
      kind: 'analysis',
      videoId: a.videoId,
      ok: true,
      cached,
      ms: Math.round(ms),
      globalBpm: +a.globalBpm.toFixed(2),
      candidates: a.bpmCandidates.slice(0, 3).map((c) => +c.bpm.toFixed(1)),
      intro: grid(a.intro),
      outro: grid(a.outro),
      tempoStable: a.tempoStable,
      confidence: +a.confidence.toFixed(2),
    });
  }

  private async decode(
    videoId: string,
    fetched: Extract<FetchResult, { ok: true }>,
  ): Promise<{ track: TrackAudio; mono: Float32Array; rate: number }> {
    const t0 = performance.now();
    const bytes = fetched.bytes;
    const arrayBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
    const full = await this.ctx.decodeAudioData(arrayBuffer as ArrayBuffer);
    const fs = full.sampleRate;
    const d = decimationFactor(fs);
    const L = full.getChannelData(0);
    const R = full.numberOfChannels > 1 ? full.getChannelData(1) : null;

    const mono = toMonoDecimated(L, R, d);
    const bounds = contentBounds(mono, fs / d) ?? {
      start: 0,
      end: full.duration,
    };

    const { introSec, outroSec } = this.lengths();
    const slice = (fromSec: number, toSec: number): TrackSlice => {
      const a = Math.max(0, Math.floor(fromSec * fs));
      const b = Math.min(full.length, Math.ceil(toSec * fs));
      const buffer = new AudioBuffer({
        length: Math.max(1, b - a),
        numberOfChannels: Math.min(2, full.numberOfChannels),
        sampleRate: fs,
      });
      for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        buffer.copyToChannel(full.getChannelData(ch).subarray(a, b), ch);
      }
      // reference: decimated blocks aligned to `a` so ref.start is exact
      const refData = toMonoDecimated(L, R, d, a, b);
      return {
        buffer,
        start: a / fs,
        ref: { data: refData, rate: fs / d, start: a / fs },
      };
    };

    const track: TrackAudio = {
      videoId,
      itag: fetched.itag,
      durationSec: full.duration,
      loudnessDb: fetched.loudnessDb,
      contentStart: bounds.start,
      contentEnd: bounds.end,
      intro: slice(0, introSec),
      outro: slice(full.duration - outroSec, full.duration),
      analysis: null,
    };
    this.log({
      kind: 'track',
      videoId,
      ok: true,
      itag: track.itag,
      durationSec: +track.durationSec.toFixed(3),
      contentStart: +track.contentStart.toFixed(3),
      contentEnd: +track.contentEnd.toFixed(3),
      fetchMs: Math.round(fetched.elapsedMs),
      decodeMs: Math.round(performance.now() - t0),
    });
    return { track, mono, rate: fs / d };
  }
}
