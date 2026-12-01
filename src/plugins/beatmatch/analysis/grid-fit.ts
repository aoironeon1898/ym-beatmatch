// Beat grid fit inside a window (design §3-B): coarse search over period and phase
/* oxlint-disable @stylistic/no-mixed-operators -- numeric DSP code; oxfmt removes the clarifying parentheses this rule asks for, so the two tools conflict */
// maximising onset strength at the beats, then least squares on refined onset times.
import { envAt, type OnsetEnvelope } from './onset';

import type { BeatGrid } from '../types';

export interface GridFitOptions {
  /** window [s] */
  from: number;
  to: number;
  bpmGuess: number;
  /** ± period search range (fraction) */
  searchFraction?: number;
  /** period step (fraction) */
  periodStep?: number;
  /** phase step [s] */
  phaseStep?: number;
  /** onset refinement radius around each predicted beat [s] */
  refineRadius?: number;
  /**
   * Optional time-domain signal for sub-frame onset refinement. Spectral flux frames
   * (≈10 ms) carry a detector latency (~24 ms on synthetic kicks); the time-domain
   * step moves each beat to the attack (see attackTime).
   */
  signal?: { x: Float32Array; rate: number };
}

/**
 * Time-domain attack time near `t` [s]: energy of the first-difference signal (emphasises
 * transients over low-frequency bodies such as kicks), first crossing of 30 % of the
 * local maximum inside [t − before, t + after], linearly interpolated.
 */
export const attackTime = (
  x: Float32Array,
  rate: number,
  t: number,
  before = 0.03,
  after = 0.03,
) => {
  const win = Math.max(2, Math.round(0.001 * rate)); // 1 ms
  const step = Math.max(1, Math.round(0.00025 * rate)); // 0.25 ms
  const lo = Math.max(win + 1, Math.floor((t - before) * rate));
  const hi = Math.min(x.length - 1, Math.ceil((t + after) * rate));
  if (hi - lo < win * 4) return null;
  const energies: number[] = [];
  const starts: number[] = [];
  for (let c = lo; c + win <= hi; c += step) {
    let s = 0;
    for (let i = c; i < c + win; i++) {
      const d = x[i] - x[i - 1];
      s += d * d;
    }
    energies.push(s);
    starts.push(c);
  }
  let max = 0;
  for (const e of energies) if (e > max) max = e;
  if (max <= 0) return null;
  const threshold = 0.3 * max;
  for (let k = 0; k < energies.length; k++) {
    if (energies[k] >= threshold) {
      if (k === 0) return starts[0] / rate;
      const e0 = energies[k - 1];
      const frac = (threshold - e0) / (energies[k] - e0);
      const sample = starts[k - 1] + frac * step;
      return sample / rate;
    }
  }
  return null;
};

const localPeak = (o: OnsetEnvelope, t: number, radius: number) => {
  const toFrame = (time: number) => (time - o.offsetSec) / o.hopSec;
  const a = Math.max(1, Math.floor(toFrame(t - radius)));
  const b = Math.min(o.env.length - 2, Math.ceil(toFrame(t + radius)));
  let best = -1;
  for (let f = a; f <= b; f++) if (best < 0 || o.env[f] > o.env[best]) best = f;
  if (best < 0) return null;
  const y0 = o.env[best - 1];
  const y1 = o.env[best];
  const y2 = o.env[best + 1];
  const denom = y0 - 2 * y1 + y2;
  const shift =
    denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
  const frame = best + shift;
  return { time: o.offsetSec + frame * o.hopSec, strength: y1 };
};

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export const fitGrid = (
  o: OnsetEnvelope,
  opts: GridFitOptions,
): BeatGrid | null => {
  const {
    from,
    to,
    bpmGuess,
    searchFraction = 0.02,
    periodStep = 0.0005,
    phaseStep = 0.002,
    refineRadius = 0.035,
    signal,
  } = opts;
  const span = to - from;
  const t0 = 60 / bpmGuess;
  if (!(span > t0 * 4)) return null;

  // 1) coarse search
  let bestScore = -1;
  let bestT = t0;
  let bestPhase = 0;
  let scoreSum = 0;
  let scoreCount = 0;
  const steps = Math.round(searchFraction / periodStep);
  for (let s = -steps; s <= steps; s++) {
    const scale = 1 + s * periodStep;
    const T = t0 * scale;
    for (let phase = 0; phase < T; phase += phaseStep) {
      let sum = 0;
      let n = 0;
      for (let t = from + phase; t < to; t += T) {
        sum += envAt(o, t);
        n++;
      }
      const score = n ? sum / n : 0;
      scoreSum += score;
      scoreCount++;
      if (score > bestScore) {
        bestScore = score;
        bestT = T;
        bestPhase = phase;
      }
    }
  }
  if (bestScore <= 0) return null;

  // 2) refine with detected onsets near each predicted beat, weighted least squares
  const xs: number[] = [];
  const ys: number[] = [];
  const ws: number[] = [];
  let predicted = 0;
  for (let i = 0, t = from + bestPhase; t < to; i++, t += bestT) {
    predicted++;
    const p = localPeak(o, t, refineRadius);
    if (p && p.strength > 0.1) {
      // the flux peak sits a few frames after the attack: search the attack before it
      const fine = signal ? attackTime(signal.x, signal.rate, p.time) : null;
      xs.push(i);
      ys.push(fine ?? p.time);
      ws.push(p.strength);
    }
  }
  let phaseTime = from + bestPhase;
  let period = bestT;
  if (xs.length >= 4) {
    let sw = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (let k = 0; k < xs.length; k++) {
      const w = ws[k];
      sw += w;
      sx += w * xs[k];
      sy += w * ys[k];
      sxx += w * xs[k] * xs[k];
      sxy += w * xs[k] * ys[k];
    }
    const det = sw * sxx - sx * sx;
    if (det > 0) {
      period = (sw * sxy - sx * sy) / det;
      phaseTime = (sy - period * sx) / sw;
    }
  }
  let sq = 0;
  for (let k = 0; k < xs.length; k++) {
    const model = phaseTime + period * xs[k];
    const e = ys[k] - model;
    sq += e * e;
  }
  const residualMs = xs.length ? Math.sqrt(sq / xs.length) * 1000 : 999;

  // first beat at or after the window start
  while (phaseTime < from - 1e-9) phaseTime += period;
  while (phaseTime - period >= from) phaseTime -= period;
  const beats: number[] = [];
  for (let t = phaseTime; t < to; t += period) beats.push(t);

  const meanScore = scoreCount ? scoreSum / scoreCount : 0;
  const contrast = bestScore > 0 ? (bestScore - meanScore) / bestScore : 0;
  const hitRate = predicted ? xs.length / predicted : 0;
  const confidence = clamp01(
    0.4 * hitRate +
      0.3 * clamp01(1 - residualMs / 25) +
      0.3 * clamp01(contrast),
  );

  return {
    bpm: 60 / period,
    period,
    phase: phaseTime,
    beats,
    downbeatIndex: null,
    downbeatConfidence: 0,
    fitResidualMs: residualMs,
    confidence,
  };
};
