import { describe, expect, it } from 'vitest';

import { isGoodLock, lockToReference, wideLock } from '@/plugins/beatmatch/analysis/correlate';
import {
  contentBounds,
  decimationFactor,
  rms,
  toMonoDecimated,
} from '@/plugins/beatmatch/analysis/preprocess';
import {
  equalPowerCurve,
  loudnessCorrection,
  planCrossfade,
} from '@/plugins/beatmatch/core/crossfade-plan';
import { HANDOFF, handoffCommand } from '@/plugins/beatmatch/core/handoff-control';
import { ALL_PHASES, canMove } from '@/plugins/beatmatch/core/phases';
import { integrateRate } from '@/plugins/beatmatch/renderer/voice';

// deterministic pseudo-noise "music"
const noise = (n: number, seed = 1) => {
  const out = new Float32Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = ((s / 2 ** 32) - 0.5) * 0.5;
  }
  return out;
};

describe('preprocess', () => {
  it('picks ~12 kHz decimation', () => {
    expect(decimationFactor(48000)).toBe(4);
    expect(decimationFactor(44100)).toBe(4);
    expect(decimationFactor(96000)).toBe(8);
    expect(decimationFactor(8000)).toBe(1);
  });

  it('downmixes and block-averages', () => {
    const l = new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]);
    const r = new Float32Array([1, 1, 1, 1, 1, 1, 1, 1]);
    expect([...toMonoDecimated(l, r, 4)]).toEqual([1, 0.5]);
    expect([...toMonoDecimated(l, null, 2, 2, 6)]).toEqual([1, 0]);
  });

  it('finds content bounds after leading silence', () => {
    const rate = 1000;
    const x = new Float32Array(10 * rate);
    x.set(noise(6 * rate), 2 * rate); // content 2 s .. 8 s
    const b = contentBounds(x, rate)!;
    expect(b.start).toBeCloseTo(2, 1);
    expect(b.end).toBeCloseTo(8, 1);
    expect(contentBounds(new Float32Array(1000), rate)).toBeNull();
    expect(rms(new Float32Array([3, 4]))).toBeCloseTo(Math.sqrt(12.5));
  });
});

describe('lockToReference', () => {
  const rate = 12000;
  const ref = { data: noise(rate * 10), rate, start: 100 }; // media 100 s .. 110 s

  it('recovers the media time of a live snippet with sub-sample precision', () => {
    const at = 4.3217; // seconds into ref
    const i0 = Math.round(at * rate);
    const live = ref.data.slice(i0, i0 + 9000);
    const r = lockToReference(ref, live, 100 + at + 0.012, 0.03)!;
    expect(isGoodLock(r)).toBe(true);
    expect(Math.abs(r.mediaTime - (100 + (i0 / rate)))).toBeLessThan(0.00002);
    expect(r.peak).toBeGreaterThan(0.99);
  });

  it('flags a lock at the window edge when the prediction is too far off', () => {
    const i0 = rate * 5;
    const live = ref.data.slice(i0, i0 + 9000);
    const r = lockToReference(ref, live, 100 + 5 + 0.5, 0.03);
    expect(isGoodLock(r)).toBe(false);
  });

  it('returns null for silence', () => {
    expect(lockToReference(ref, new Float32Array(9000), 102, 0.03)).toBeNull();
  });

  it('tolerates gain and small noise', () => {
    const i0 = rate * 2;
    const extra = noise(9000, 7);
    const live = ref.data.slice(i0, i0 + 9000).map((v, i) => (0.3 * v) + (0.02 * extra[i]));
    const r = lockToReference(ref, live, 102.001, 0.03)!;
    expect(isGoodLock(r)).toBe(true);
    expect(Math.abs(r.mediaTime - 102)).toBeLessThan(0.0001);
  });
});

describe('planCrossfade', () => {
  const base = {
    aContentEnd: 180,
    aDuration: 181,
    aPosition: 60,
    bContentStart: 0.4,
    fadeSec: 8,
    alphaA: 0.5,
    loudnessA: -2,
    loudnessB: 1,
  };

  it('hands off fadeSec before the end of content', () => {
    const p = planCrossfade(base)!;
    expect(p.handoffMedia).toBe(172);
    expect(p.gainSwitch).toBe(0.5);
    expect(p.introOffset).toBe(0.4);
    // A (−2 dB) is not attenuated, B (+1 dB) is attenuated by 1 dB
    expect(p.gainB).toBeCloseTo(0.5 * (10 ** (-1 / 20)));
  });

  it('models YTM normalisation as attenuation only', () => {
    // both loud: plain difference
    expect(loudnessCorrection(2, 5)).toBeCloseTo(10 ** (-3 / 20));
    // B quiet (negative loudness) is not boosted above the user volume
    expect(loudnessCorrection(0, -4)).toBe(1);
    // A was attenuated by 3 dB, B is quiet → B plays 3 dB louder than A did
    expect(loudnessCorrection(3, -2)).toBeCloseTo(10 ** (3 / 20));
    expect(loudnessCorrection(null, 0)).toBe(1);
  });

  it('clamps the correction to ±6 dB', () => {
    expect(loudnessCorrection(0, 20)).toBeCloseTo(10 ** (-6 / 20));
    expect(loudnessCorrection(20, 0)).toBeCloseTo(10 ** (6 / 20));
  });

  it('still plans inside the controller arming window (regression)', () => {
    // controller arms when ≤ 2 s remain; planning must succeed there
    expect(planCrossfade({ ...base, aPosition: 172 - 1.9 })).not.toBeNull();
    expect(planCrossfade({ ...base, aPosition: 172 - 0.6 })).not.toBeNull();
  });

  it('refuses when too close to the handoff point', () => {
    expect(planCrossfade({ ...base, aPosition: 171.7 })).toBeNull();
    expect(planCrossfade({ ...base, fadeSec: 0 })).toBeNull();
    expect(planCrossfade({ ...base, alphaA: 0 })).toBeNull();
  });

  it('uses the shorter of content end and duration', () => {
    expect(planCrossfade({ ...base, aContentEnd: 999 })!.handoffMedia).toBe(173);
  });
});

describe('equalPowerCurve', () => {
  it('keeps power constant across the fade', () => {
    const a = equalPowerCurve(65, 'in');
    const b = equalPowerCurve(65, 'out');
    for (let i = 0; i < a.length; i++) expect((a[i] ** 2) + (b[i] ** 2)).toBeCloseTo(1, 5);
    expect(a[0]).toBe(0);
    expect(b[0]).toBe(1);
  });
});

describe('handoffCommand', () => {
  const base = {
    delta: 0,
    seeksDone: 0,
    gliding: false,
    stableSince: null,
    now: 10,
    overlapEnd: 12,
    deadline: 30,
  };

  it('seeks YTM for large errors', () => {
    expect(handoffCommand({ ...base, delta: 0.8 })).toEqual({ action: 'seek', by: 0.8 });
    // ~0.1 s residuals are left to the PCM glide (seeks are not that precise)
    expect(handoffCommand({ ...base, delta: 0.1 }).action).toBe('glide');
  });

  it('glides the PCM for small errors instead of seeking', () => {
    const c = handoffCommand({ ...base, delta: 0.02 });
    expect(c.action).toBe('glide');
    if (c.action === 'glide') {
      expect(c.by).toBe(0.02);
      // rate change stays within 0.3 %
      expect(Math.abs(c.by / c.duration)).toBeLessThanOrEqual(HANDOFF.maxGlideRate + 1e-12);
    }
  });

  it('glides for large errors once the seek budget is spent', () => {
    expect(handoffCommand({ ...base, delta: 0.5, seeksDone: HANDOFF.maxSeeks }).action).toBe('glide');
  });

  it('shortens the glide to fit before the deadline', () => {
    const c = handoffCommand({ ...base, delta: 0.02, now: 26 });
    expect(c.action).toBe('glide');
    if (c.action === 'glide') expect(c.duration).toBeCloseTo(30 - HANDOFF.verifySec - 26);
  });

  it('holds while a glide runs', () => {
    expect(handoffCommand({ ...base, delta: 0.02, gliding: true })).toEqual({ action: 'hold' });
  });

  it('holds while aligned but not yet stable or still overlapping', () => {
    expect(handoffCommand({ ...base, delta: 0.001 }).action).toBe('hold');
    expect(handoffCommand({ ...base, delta: 0.001, stableSince: 9 }).action).toBe('hold');
  });

  it('switches once stable after the overlap', () => {
    expect(handoffCommand({ ...base, delta: 0.001, stableSince: 12, now: 12.6 })).toEqual({
      action: 'switch',
      forced: false,
    });
  });

  it('forces the switch at the deadline', () => {
    expect(handoffCommand({ ...base, delta: 0.2, now: 30 })).toEqual({ action: 'switch', forced: true });
  });
});

describe('integrateRate (PCM glide position)', () => {
  it('accounts for a glide segment exactly', () => {
    const steps = [
      { t: 0, rate: 1 },
      { t: 2, rate: 0.997 },
      { t: 12, rate: 1 },
    ];
    expect(integrateRate(steps, 0, 1)).toBeCloseTo(1);
    // after the glide the voice is 10 s * 0.003 = 30 ms behind real time
    expect(integrateRate(steps, 0, 20)).toBeCloseTo(20 - 0.03, 10);
  });
});

describe('phases', () => {
  it('every phase can eventually return to idle', () => {
    for (const p of ALL_PHASES) {
      const seen = new Set([p]);
      const queue = [p];
      while (queue.length) {
        const cur = queue.shift()!;
        for (const next of ALL_PHASES) {
          if (canMove(cur, next) && !seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
      expect(seen.has('idle')).toBe(true);
    }
  });

  it('recovering only leads to idle', () => {
    expect(ALL_PHASES.filter((p) => canMove('recovering', p))).toEqual(['idle']);
  });
});

describe('wideLock', () => {
  const rate = 12000;
  let s = 3;
  const data = new Float32Array(rate * 20).map(() => {
    s = ((s * 1664525) + 1013904223) >>> 0;
    return ((s / 2 ** 32) - 0.5) * 0.5;
  });
  const ref = { data, rate, start: 0 };

  it('finds the position when the prediction is off by seconds', () => {
    const i0 = Math.round(7.3 * rate);
    const live = data.slice(i0, i0 + 9000);
    // prediction 1.8 s off (e.g. stuck player clock); the narrow search cannot reach it
    expect(isGoodLock(lockToReference(ref, live, 7.3 - 1.8, 0.15))).toBe(false);
    const r = wideLock(ref, live, 7.3 - 1.8, 3)!;
    expect(isGoodLock(r)).toBe(true);
    expect(Math.abs(r.mediaTime - (i0 / rate))).toBeLessThan(0.00005);
  });

  it('works when the prediction is before the reference start', () => {
    const live = data.slice(2400, 2400 + 9000); // true position 0.2 s
    const r = wideLock(ref, live, -0.44, 3)!;
    expect(isGoodLock(r)).toBe(true);
    expect(Math.abs(r.mediaTime - 0.2)).toBeLessThan(0.00005);
  });
});
