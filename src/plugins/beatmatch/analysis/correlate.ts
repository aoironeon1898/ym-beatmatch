// Normalised cross-correlation lock (design §3-D, measured in ADR-0001).
// Finds where a live (tapped) snippet sits inside a reference signal of the same track.

export interface Reference {
  /** decimated mono samples */
  data: Float32Array;
  /** sample rate of `data` */
  rate: number;
  /** media time of data[0] [s] */
  start: number;
}

export interface LockResult {
  /** media time of live[0] [s] */
  mediaTime: number;
  /** NCC at the best lag (−1..1) */
  peak: number;
  /** best NCC outside ±guard samples around the peak */
  second: number;
  /** the best lag was at the edge of the search window (true offset may be outside) */
  atEdge: boolean;
}

/**
 * @param predicted media time we expect live[0] to be at (from the coarse clock)
 * @param searchSec half-width of the search window [s]
 */
export const lockToReference = (
  ref: Reference,
  live: Float32Array,
  predicted: number,
  searchSec: number,
): LockResult | null => {
  const n = live.length;
  if (n < 32) return null;
  const center = Math.round((predicted - ref.start) * ref.rate);
  const w = Math.max(1, Math.round(searchSec * ref.rate));

  let liveEnergy = 0;
  for (let i = 0; i < n; i++) liveEnergy += live[i] * live[i];
  if (liveEnergy < 1e-8) return null;

  const span = 2 * w;
  const scores = new Float32Array(span + 1).fill(-2);
  let valid = 0;
  for (let lag = -w; lag <= w; lag++) {
    const s = center + lag;
    if (s < 0 || s + n > ref.data.length) continue;
    let dot = 0;
    let e = 0;
    for (let i = 0; i < n; i++) {
      const r = ref.data[s + i];
      dot += r * live[i];
      e += r * r;
    }
    if (e < 1e-12) continue;
    scores[lag + w] = dot / Math.sqrt(liveEnergy * e);
    valid++;
  }
  if (valid === 0) return null;

  let best = 0;
  for (let i = 1; i < scores.length; i++)
    if (scores[i] > scores[best]) best = i;
  const guard = Math.max(3, Math.round(0.0005 * ref.rate));
  let second = -2;
  for (let i = 0; i < scores.length; i++) {
    if (Math.abs(i - best) > guard) second = Math.max(second, scores[i]);
  }

  // parabolic interpolation for sub-sample precision
  const y1 = scores[best];
  const y0 = best > 0 && scores[best - 1] > -2 ? scores[best - 1] : y1;
  const y2 =
    best < scores.length - 1 && scores[best + 1] > -2 ? scores[best + 1] : y1;
  const twiceY1 = 2 * y1;
  const denom = y0 - twiceY1 + y2;
  const frac =
    denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;

  const index = center + (best - w) + frac;
  const offsetSec = index / ref.rate;
  return {
    mediaTime: ref.start + offsetSec,
    peak: y1,
    second,
    atEdge: best === 0 || best === scores.length - 1,
  };
};

/** Acceptance rule from ADR-0001 measurements. */
export const isGoodLock = (
  r: LockResult | null,
  minPeak = 0.6,
): r is LockResult => !!r && !r.atEdge && r.peak >= minPeak;

/** Block-average decimation by `k` (for coarse wide searches). */
export const decimateBy = (x: Float32Array, k: number) => {
  const n = Math.floor(x.length / k);
  const out = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    let sum = 0;
    const base = j * k;
    for (let i = 0; i < k; i++) sum += x[base + i];
    out[j] = sum / k;
  }
  return out;
};

/**
 * Wide search (±`searchSec`) when the predicted position is unreliable: correlate
 * `k`× decimated copies first, then refine at full rate around the coarse hit.
 */
export const wideLock = (
  ref: Reference,
  live: Float32Array,
  predicted: number,
  searchSec: number,
  k = 8,
): LockResult | null => {
  const coarseRef: Reference = {
    data: decimateBy(ref.data, k),
    rate: ref.rate / k,
    start: ref.start,
  };
  const coarse = lockToReference(
    coarseRef,
    decimateBy(live, k),
    predicted,
    searchSec,
  );
  if (!coarse || coarse.atEdge || coarse.peak < 0.5) return null;
  const refinedSearch = (2 * k) / ref.rate;
  return lockToReference(ref, live, coarse.mediaTime, refinedSearch);
};
