// Minimal iterative radix-2 FFT (in place), plus a cached Hann window.
/* oxlint-disable @stylistic/no-mixed-operators -- numeric DSP code; oxfmt removes the clarifying parentheses this rule asks for, so the two tools conflict */

const twiddleCache = new Map<
  number,
  { cos: Float32Array; sin: Float32Array }
>();
const windowCache = new Map<number, Float32Array>();

const twiddles = (n: number) => {
  let t = twiddleCache.get(n);
  if (!t) {
    const half = n / 2;
    const cos = new Float32Array(half);
    const sin = new Float32Array(half);
    for (let k = 0; k < half; k++) {
      const angle = (-2 * Math.PI * k) / n;
      cos[k] = Math.cos(angle);
      sin[k] = Math.sin(angle);
    }
    t = { cos, sin };
    twiddleCache.set(n, t);
  }
  return t;
};

export const hann = (n: number) => {
  let w = windowCache.get(n);
  if (!w) {
    w = new Float32Array(n);
    const denom = n - 1;
    for (let i = 0; i < n; i++) {
      const phase = (2 * Math.PI * i) / denom;
      w[i] = 0.5 - 0.5 * Math.cos(phase);
    }
    windowCache.set(n, w);
  }
  return w;
};

/** In-place complex FFT. `n` must be a power of two. */
export const fft = (re: Float32Array, im: Float32Array) => {
  const n = re.length;
  // bit reversal
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  const { cos, sin } = twiddles(n);
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = sin[k * step];
        const a = start + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
};
