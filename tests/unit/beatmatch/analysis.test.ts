import { describe, expect, it } from 'vitest';

import { analyzeTrack } from '@/plugins/beatmatch/analysis/analyze';
import { fft } from '@/plugins/beatmatch/analysis/fft';
import { foldBpm } from '@/plugins/beatmatch/analysis/tempo';

const RATE = 12000;

const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = ((s * 1664525) + 1013904223) >>> 0;
    return (s / 2 ** 32) - 0.5;
  };
};

/**
 * Synthetic drum loop: kick on every beat, hat on 8ths, light noise floor,
 * `lead` seconds of silence. `tempo(t)` gives BPM at time t (piecewise allowed).
 */
const drumTrack = ({
  seconds,
  lead = 2,
  tempo,
  seed = 1,
}: {
  seconds: number;
  lead?: number;
  tempo: (t: number) => number;
  seed?: number;
}) => {
  const n = Math.round(seconds * RATE);
  const x = new Float32Array(n);
  const noise = rng(seed);
  const beats: number[] = [];
  let t = lead;
  while (t < seconds - 0.5) {
    beats.push(t);
    t += 60 / tempo(t);
  }
  const addKick = (at: number, gain: number) => {
    const s0 = Math.round(at * RATE);
    const len = Math.round(0.15 * RATE);
    for (let i = 0; i < len && s0 + i < n; i++) {
      const time = i / RATE;
      const env = Math.exp(-time / 0.04);
      const tone = Math.sin(2 * Math.PI * 60 * time);
      x[s0 + i] += gain * env * tone;
      if (i < 0.005 * RATE) x[s0 + i] += gain * 0.5 * noise();
    }
  };
  const addHat = (at: number, gain: number) => {
    const s0 = Math.round(at * RATE);
    const len = Math.round(0.03 * RATE);
    for (let i = 0; i < len && s0 + i < n; i++) {
      const env = Math.exp(-(i / RATE) / 0.008);
      x[s0 + i] += gain * env * noise();
    }
  };
  for (let k = 0; k < beats.length; k++) {
    addKick(beats[k], 0.8);
    addHat(beats[k], 0.2);
    const next = beats[k + 1] ?? (beats[k] + (60 / tempo(beats[k])));
    addHat((beats[k] + next) / 2, 0.15);
  }
  const leadSamples = Math.round(lead * RATE);
  for (let i = leadSamples; i < n; i++) x[i] += 0.01 * noise();
  return { x, beats };
};

/** Mean and spread of (fitted beat − nearest true beat). */
const phaseStats = (fitted: number[], truth: number[]) => {
  const errs = fitted.map((b) => {
    let best = Infinity;
    for (const t of truth) if (Math.abs(b - t) < Math.abs(best)) best = b - t;
    return best;
  });
  const mean = errs.reduce((a, b) => a + b, 0) / errs.length;
  const sd = Math.sqrt(errs.reduce((a, b) => a + ((b - mean) ** 2), 0) / errs.length);
  return { mean, sd };
};

describe('fft', () => {
  it('puts a pure tone in its bin', () => {
    const n = 256;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.cos((2 * Math.PI * 8 * i) / n);
    fft(re, im);
    const mag = (k: number) => Math.hypot(re[k], im[k]);
    expect(mag(8)).toBeCloseTo(n / 2, 1);
    expect(mag(9)).toBeLessThan(1e-3);
  });
});

describe('foldBpm', () => {
  it.each([
    [200, 100],
    [174, 174],
    [75, 150],
    [360, 90],
  ])('%d → %d', (input, expected) => {
    expect(foldBpm(input)).toBeCloseTo(expected);
  });
});

describe('analyzeTrack on synthetic drums', () => {
  it.each([92, 128, 150, 174.5, 200])('finds %d BPM and its beat grid', (bpm) => {
    const { x, beats } = drumTrack({ seconds: 60, tempo: () => bpm, seed: Math.round(bpm) });
    const a = analyzeTrack({ videoId: 'synthetic', sourceItag: 0, mono: x, rate: RATE });

    const expected = foldBpm(bpm);
    expect(Math.abs(a.globalBpm - expected) / expected).toBeLessThan(0.01);
    for (const grid of [a.intro!, a.outro!]) {
      expect(grid).not.toBeNull();
      // refined window tempo is much tighter than the global estimate
      expect(Math.abs(grid.bpm - expected) / expected).toBeLessThan(0.001);
      // beats land on true beats (or every other one when folded): a constant
      // detector latency is fine (it cancels between tracks), jitter must be tiny
      const { mean, sd } = phaseStats(grid.beats, beats);
      expect(Math.abs(mean)).toBeLessThan(0.003);
      expect(sd).toBeLessThan(0.002);
      expect(grid.confidence).toBeGreaterThan(0.6);
    }
    expect(a.tempoStable).toBe(true);
    // leading silence is skipped
    expect(a.contentStart).toBeGreaterThan(1.9);
    expect(a.contentStart).toBeLessThan(2.1);
  });

  it('flags a tempo change between intro and outro', () => {
    const { x } = drumTrack({ seconds: 70, tempo: (t) => (t < 35 ? 140 : 152) });
    const a = analyzeTrack({ videoId: 'synthetic', sourceItag: 0, mono: x, rate: RATE });
    expect(a.intro!.bpm).toBeCloseTo(140, 0);
    expect(a.outro!.bpm).toBeCloseTo(152, 0);
    expect(a.tempoStable).toBe(false);
  });

  it('reports low confidence for beatless noise', () => {
    const noise = rng(9);
    const x = new Float32Array(40 * RATE).map(() => 0.2 * noise());
    const a = analyzeTrack({ videoId: 'noise', sourceItag: 0, mono: x, rate: RATE });
    expect(a.confidence).toBeLessThan(0.6);
  });

  it('analyses a 4-minute track quickly', () => {
    const { x } = drumTrack({ seconds: 240, tempo: () => 150 });
    const t0 = performance.now();
    analyzeTrack({ videoId: 'long', sourceItag: 0, mono: x, rate: RATE });
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});
