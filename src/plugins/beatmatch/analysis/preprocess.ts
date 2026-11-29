// Pure signal helpers shared by the renderer (reference PCM) and the tap worklet.
// The tap worklet uses the SAME block-average decimation, so live and reference
// signals are filtered identically before correlation.

/** Decimation factor giving ~12 kHz (4 at 48 kHz, 4 at 44.1 kHz). */
export const decimationFactor = (sampleRate: number) =>
  Math.max(1, Math.round(sampleRate / 12000));

/**
 * Mono downmix + block-average decimation over [from, to) input samples.
 * Output sample j covers input samples [from + j·d, from + (j+1)·d).
 */
export const toMonoDecimated = (
  left: Float32Array,
  right: Float32Array | null,
  d: number,
  from = 0,
  to = left.length,
) => {
  const r = right ?? left;
  const start = Math.max(0, from);
  const end = Math.min(left.length, to);
  const n = Math.max(0, Math.floor((end - start) / d));
  const out = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    let s = 0;
    const blockOffset = j * d;
    const base = start + blockOffset;
    for (let k = 0; k < d; k++) s += left[base + k] + r[base + k];
    out[j] = s / (2 * d);
  }
  return out;
};

export const rms = (x: Float32Array, from = 0, to = x.length) => {
  const a = Math.max(0, from);
  const b = Math.min(x.length, to);
  if (b <= a) return 0;
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / (b - a));
};

export const toDb = (linear: number) => 20 * Math.log10(Math.max(linear, 1e-9));

/**
 * First / last position where the windowed RMS exceeds `thresholdDb` (dBFS).
 * `x` is a (decimated) mono signal at `rate` Hz. Returns seconds, or null if silent.
 */
export const contentBounds = (
  x: Float32Array,
  rate: number,
  { windowSec = 0.05, thresholdDb = -45 } = {},
) => {
  const w = Math.max(1, Math.round(windowSec * rate));
  const threshold = 10 ** (thresholdDb / 20);
  const windows = Math.floor(x.length / w);
  let first = -1;
  let last = -1;
  for (let i = 0; i < windows; i++) {
    if (rms(x, i * w, (i + 1) * w) >= threshold) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return null;
  return { start: (first * w) / rate, end: ((last + 1) * w) / rate };
};
