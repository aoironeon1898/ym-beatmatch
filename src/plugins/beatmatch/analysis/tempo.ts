// Global tempo from the onset envelope: autocorrelation + harmonic scoring (design §3-B).
/* oxlint-disable @stylistic/no-mixed-operators -- numeric DSP code; oxfmt removes the clarifying parentheses this rule asks for, so the two tools conflict */
import type { OnsetEnvelope } from './onset';

export interface TempoCandidate {
  bpm: number;
  score: number;
}

/** Tempo range we fold the main tempo into (design: prefer 90–180 for Vocaloid). */
export const FOLD_MIN = 90;
export const FOLD_MAX = 180;

export const foldBpm = (bpm: number, min = FOLD_MIN, max = FOLD_MAX) => {
  let b = bpm;
  while (b < min) b *= 2;
  while (b >= max) b /= 2;
  return b;
};

const autocorrelation = (x: Float32Array, minLag: number, maxLag: number) => {
  const n = x.length;
  const out = new Float32Array(maxLag + 2);
  let zero = 0;
  for (let i = 0; i < n; i++) zero += x[i] * x[i];
  if (zero <= 0) return out;
  for (let lag = Math.max(1, minLag - 1); lag <= maxLag + 1 && lag < n; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag];
    // unbiased-ish normalisation so long lags are not penalised by overlap length
    const overlap = n - lag;
    out[lag] = s / overlap / (zero / n);
  }
  return out;
};

/** Value at a fractional lag (linear interpolation). */
const at = (r: Float32Array, lag: number) => {
  if (lag < 0 || lag >= r.length - 1) return 0;
  const i = Math.floor(lag);
  const frac = lag - i;
  return r[i] + (r[i + 1] - r[i]) * frac;
};

/**
 * Tempo candidates sorted by score (best first). Each candidate is a local ACF peak
 * scored with its harmonics (2τ, 4τ) and sub-harmonic (τ/2).
 */
export const tempoCandidates = (
  o: OnsetEnvelope,
  { minBpm = 55, maxBpm = 240, max = 5 } = {},
): TempoCandidate[] => {
  const minLag = Math.floor(60 / maxBpm / o.hopSec);
  const maxLag = Math.ceil(60 / minBpm / o.hopSec);
  // harmonics need up to 4× the longest lag
  const r = autocorrelation(o.env, minLag, maxLag * 4);
  const peaks: TempoCandidate[] = [];
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (!(r[lag] > r[lag - 1] && r[lag] >= r[lag + 1])) continue;
    const y0 = r[lag - 1];
    const y1 = r[lag];
    const y2 = r[lag + 1];
    const denom = y0 - 2 * y1 + y2;
    const shift = denom !== 0 ? (0.5 * (y0 - y2)) / denom : 0;
    const tau = lag + Math.max(-0.5, Math.min(0.5, shift));
    const harmonic = 0.5 * at(r, 2 * tau) + 0.25 * at(r, 4 * tau);
    const sub = 0.25 * at(r, tau / 2);
    const score = y1 + harmonic + sub;
    peaks.push({ bpm: 60 / (tau * o.hopSec), score });
  }
  return peaks.sort((a, b) => b.score - a.score).slice(0, max);
};

/** Main tempo: best candidate folded into [FOLD_MIN, FOLD_MAX). */
export const mainTempo = (candidates: TempoCandidate[]) =>
  candidates.length ? foldBpm(candidates[0].bpm) : null;
