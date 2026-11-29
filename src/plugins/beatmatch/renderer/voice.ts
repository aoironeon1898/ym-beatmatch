// One PCM voice (AudioBufferSourceNode → gain → mixBus), sample-accurately scheduled.
// Phase 2 uses it for both A's tail and B's intro. Normally rate 1; `glide()` applies a
// tiny temporary playbackRate change (≤ 0.3 %, inaudible) to absorb a measured offset.
// Phase 5 replaces the tail with signalsmith-stretch.

/** Piecewise-constant playback rate: rate applies from ctx time `t`. */
interface RateStep {
  t: number;
  rate: number;
}

export class PcmVoice {
  readonly gain: GainNode;
  private source: AudioBufferSourceNode | null = null;
  private buffer: AudioBuffer | null = null;
  /** media time of buffer sample 0 */
  private bufferStart = 0;
  /** ctx time / media time pair when playback starts */
  private startCtx = 0;
  private startMedia = 0;
  private steps: RateStep[] = [];
  private glideEnd = 0;

  constructor(
    private readonly ctx: AudioContext,
    output: AudioNode,
  ) {
    this.gain = ctx.createGain();
    this.gain.gain.value = 0;
    this.gain.connect(output);
  }

  get active() {
    return this.source !== null;
  }

  load(buffer: AudioBuffer, bufferStart: number) {
    this.stopNow();
    this.buffer = buffer;
    this.bufferStart = bufferStart;
  }

  /** End of the loaded audio in media time. */
  get mediaEnd() {
    return this.buffer ? this.bufferStart + this.buffer.duration : 0;
  }

  /** Plays so that `mediaTime` sounds exactly at ctx time `when`. */
  startAt(when: number, mediaTime: number) {
    if (!this.buffer) throw new Error('PcmVoice: nothing loaded');
    this.stopNow();
    const offset = mediaTime - this.bufferStart;
    if (offset < 0 || offset >= this.buffer.duration) {
      throw new Error(`PcmVoice: media time ${mediaTime} outside loaded range`);
    }
    const src = new AudioBufferSourceNode(this.ctx, { buffer: this.buffer });
    src.connect(this.gain);
    src.start(when, offset);
    this.source = src;
    this.startCtx = when;
    this.startMedia = mediaTime;
    this.steps = [{ t: when, rate: 1 }];
    this.glideEnd = 0;
  }

  /** Media time that sounds at ctx time `t` (integrates the rate steps). */
  positionAt(t: number) {
    return this.startMedia + integrateRate(this.steps, this.startCtx, t);
  }

  /** ctx time at which `mediaTime` sounds (rate-1 approximation; glides are tiny). */
  ctxTimeOf(mediaTime: number) {
    return this.startCtx + (mediaTime - this.startMedia);
  }

  /** True while a glide is scheduled or running at ctx time `t`. */
  isGliding(t: number) {
    return t < this.glideEnd;
  }

  /**
   * Shift playback by −`by` seconds over `duration` (positive `by` slows the voice so it
   * falls back by `by`). Starts at ctx time `at`.
   */
  glide(at: number, by: number, duration: number) {
    if (!this.source || duration <= 0) return;
    const shiftRate = by / duration;
    const rate = 1 - shiftRate;
    const end = at + duration;
    const p = this.source.playbackRate;
    p.setValueAtTime(rate, at);
    p.setValueAtTime(1, end);
    this.steps = this.steps.filter((s) => s.t < at);
    this.steps.push({ t: at, rate }, { t: end, rate: 1 });
    this.glideEnd = end;
  }

  stopAt(t: number) {
    this.source?.stop(t);
  }

  /** Quick fade-out then stop (abort path). */
  abort(fadeSec = 0.05) {
    const now = this.ctx.currentTime;
    const g = this.gain.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(0, now + fadeSec);
    this.source?.stop(now + fadeSec + 0.01);
    this.source = null;
  }

  private stopNow() {
    try {
      this.source?.stop();
    } catch {
      // not started yet
    }
    this.source?.disconnect();
    this.source = null;
  }

  /** Release the PCM (after a transition). */
  release() {
    this.stopNow();
    this.buffer = null;
    const g = this.gain.gain;
    g.cancelScheduledValues(0);
    g.value = 0;
  }

  dispose() {
    this.release();
    this.gain.disconnect();
  }
}

/** ∫ rate dt from `from` to `t` over piecewise-constant steps (exported for tests). */
export const integrateRate = (steps: RateStep[], from: number, t: number) => {
  if (t <= from) return t - from;
  let acc = 0;
  for (let i = 0; i < steps.length; i++) {
    const a = Math.max(steps[i].t, from);
    const b = Math.min(i + 1 < steps.length ? steps[i + 1].t : Infinity, t);
    if (b > a) acc += (b - a) * steps[i].rate;
  }
  const first = steps[0]?.t ?? from;
  if (first > from) acc += Math.min(first, t) - from; // before the first step: rate 1
  return acc;
};
