// Maps the player's media time to AudioContext render time (design §3-D, ADR-0001).
//   coarse: median of (ctx.currentTime − track media time) sampled by a timer
//           (rAF stops in background windows). Track media time comes from the player
//           API: with gapless playback video.currentTime keeps running across tracks.
//   fine:   normalised cross-correlation of the tap against the track's reference PCM
import {
  isGoodLock,
  lockToReference,
  wideLock,
  type Reference,
} from '../analysis/correlate';
import { rms } from '../analysis/preprocess';

import type { Tap } from './tap';

export interface MediaClock {
  /** ctxTime = c + mediaTime */
  c: number;
  quality: 'fine' | 'coarse';
  peak: number;
  /** tap RMS / reference RMS over the locked window (effective player gain) */
  alpha: number;
  lockedAt: number;
}

const COARSE_SAMPLES = 15;
const LIVE_SEC = 0.75;
/** coarse is ~2 ms off with ~1.4 ms jitter (ADR-0001), so search narrow first */
const SEARCH_STEPS = [0.03, 0.15];
/**
 * Fallback search half-width [s]. The player API's track time can be stuck or offset
 * for a while after a track change (Phase 3 runs: −0.44 s, not advancing), which puts
 * the prediction outside the narrow windows.
 */
const WIDE_SEARCH_SEC = 3;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

export class ClockSync {
  private coarse: number[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly ctx: AudioContext,
    private readonly video: HTMLVideoElement,
    private readonly tap: Tap,
    /** position inside the current track [s] (api.getCurrentTime) */
    private readonly mediaTime: () => number,
  ) {}

  start() {
    this.timer = setInterval(() => {
      const v = this.video;
      if (v.paused || v.seeking || v.readyState < 3) return;
      this.coarse.push(this.ctx.currentTime - this.mediaTime());
      if (this.coarse.length > 60) this.coarse.shift();
    }, 50);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Our own seek moved the media time by `shift` seconds: coarse samples stay valid
   * after subtracting it, so re-locking only needs fresh tap audio (~0.75 s).
   */
  shift(shift: number) {
    this.coarse = this.coarse.map((c) => c - shift);
    this.tap.clear();
  }

  /** Call on track change / user seek / rate change: old samples no longer apply. */
  reset() {
    this.coarse = [];
    this.tap.clear();
  }

  /** The last successful lock needed the wide search (debug). */
  lastWide = false;

  /** Why the last lock() returned null (debug). */
  lastFailure: Record<string, unknown> | null = null;

  coarseClock(): number | null {
    if (this.coarse.length < COARSE_SAMPLES) return null;
    return median(this.coarse.slice(-COARSE_SAMPLES));
  }

  /** Fine lock against `ref`. Returns null if not possible right now. */
  lock(ref: Reference): MediaClock | null {
    const c0 = this.coarseClock();
    if (c0 == null) {
      this.lastFailure = { why: 'coarse', samples: this.coarse.length };
      return null;
    }
    const live = this.tap.latest(LIVE_SEC);
    if (!live) {
      this.lastFailure = { why: 'tap-empty' };
      return null;
    }
    const predicted = live.startTime - c0;
    let last: unknown = null;
    const attempts = [
      ...SEARCH_STEPS.map(
        (search) => () => lockToReference(ref, live.data, predicted, search),
      ),
      () => wideLock(ref, live.data, predicted, WIDE_SEARCH_SEC),
    ];
    for (const [i, attempt] of attempts.entries()) {
      const r = attempt();
      last = r && { peak: +r.peak.toFixed(3), atEdge: r.atEdge, attempt: i };
      if (isGoodLock(r)) {
        this.lastWide = i === attempts.length - 1;
        const i0 = Math.round((r.mediaTime - ref.start) * ref.rate);
        const refRms = rms(ref.data, i0, i0 + live.data.length);
        return {
          c: live.startTime - r.mediaTime,
          quality: 'fine',
          peak: r.peak,
          alpha: refRms > 0 ? rms(live.data) / refRms : 0,
          lockedAt: this.ctx.currentTime,
        };
      }
    }
    const refSec = ref.data.length / ref.rate;
    this.lastFailure = {
      why: 'no-match',
      predicted: +predicted.toFixed(3),
      refStart: +ref.start.toFixed(3),
      refEnd: +(ref.start + refSec).toFixed(3),
      liveRms: +rms(live.data).toFixed(4),
      last,
    };
    return null;
  }
}
