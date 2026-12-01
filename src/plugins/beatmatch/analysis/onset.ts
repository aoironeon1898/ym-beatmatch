// Onset strength envelope: log-magnitude spectral flux (design §3-B).
/* oxlint-disable @stylistic/no-mixed-operators -- numeric DSP code; oxfmt removes the clarifying parentheses this rule asks for, so the two tools conflict */
import { fft, hann } from './fft';

export interface OnsetEnvelope {
  /** onset strength per frame (≥ 0, mean-removed, normalised to max 1) */
  env: Float32Array;
  /** seconds per frame */
  hopSec: number;
  /** time attributed to frame 0 [s] relative to the signal start (≈ window end) */
  offsetSec: number;
}

export interface OnsetOptions {
  win?: number;
  hop?: number;
  /** lowest / highest bin frequency included [Hz] */
  minHz?: number;
  maxHz?: number;
  /** local mean removal window [s] */
  meanSec?: number;
}

export const spectralFlux = (
  x: Float32Array,
  rate: number,
  {
    win = 1024,
    hop = 128,
    minHz = 30,
    maxHz = 5000,
    meanSec = 0.4,
  }: OnsetOptions = {},
): OnsetEnvelope => {
  const frames = Math.max(0, Math.floor((x.length - win) / hop) + 1);
  const bins = win / 2;
  const binHz = rate / win;
  const lo = Math.max(1, Math.floor(minHz / binHz));
  const hi = Math.min(bins - 1, Math.ceil(maxHz / binHz));
  const w = hann(win);
  const re = new Float32Array(win);
  const im = new Float32Array(win);
  let prev = new Float32Array(bins);
  let cur = new Float32Array(bins);
  const raw = new Float32Array(frames);

  for (let f = 0; f < frames; f++) {
    const base = f * hop;
    for (let i = 0; i < win; i++) {
      re[i] = x[base + i] * w[i];
      im[i] = 0;
    }
    fft(re, im);
    let flux = 0;
    for (let k = lo; k <= hi; k++) {
      const power = re[k] * re[k] + im[k] * im[k];
      cur[k] = Math.log1p(1000 * Math.sqrt(power));
      const d = cur[k] - prev[k];
      if (d > 0 && f > 0) flux += d;
    }
    raw[f] = flux;
    [prev, cur] = [cur, prev];
  }

  // remove the local mean (slow loudness changes) and half-wave rectify
  const hopSec = hop / rate;
  const half = Math.max(1, Math.round(meanSec / hopSec / 2));
  const env = new Float32Array(frames);
  let sum = 0;
  let count = 0;
  let lo2 = 0;
  let hi2 = -1;
  let max = 0;
  for (let f = 0; f < frames; f++) {
    const wantHi = Math.min(frames - 1, f + half);
    const wantLo = Math.max(0, f - half);
    while (hi2 < wantHi) {
      hi2++;
      sum += raw[hi2];
      count++;
    }
    while (lo2 < wantLo) {
      sum -= raw[lo2];
      lo2++;
      count--;
    }
    const v = raw[f] - sum / count;
    env[f] = v > 0 ? v : 0;
    if (env[f] > max) max = env[f];
  }
  if (max > 0) for (let f = 0; f < frames; f++) env[f] /= max;

  // With log compression the flux reacts as soon as an attack enters the trailing edge
  // of the window, so a frame is timed at its window end (measured: flux peaks ~37 ms
  // before the attack when timed at the window centre).
  const offsetSec = (win - hop / 2) / rate;
  return { env, hopSec, offsetSec };
};

/** Linear interpolation of the envelope at time `t` [s]. */
export const envAt = (o: OnsetEnvelope, t: number) => {
  const pos = (t - o.offsetSec) / o.hopSec;
  if (pos < 0 || pos > o.env.length - 1) return 0;
  const i = Math.floor(pos);
  const frac = pos - i;
  const a = o.env[i];
  const b = o.env[Math.min(o.env.length - 1, i + 1)];
  return a + (b - a) * frac;
};
