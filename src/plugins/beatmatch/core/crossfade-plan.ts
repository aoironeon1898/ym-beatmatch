// Phase 2 crossfade planning (rate 1, no beat alignment). Pure.
// Timeline (media time of A): at handoffMedia the player is swapped for the A tail PCM
// (same content, 10 ms), YTM advances to B, and B's intro PCM fades in over `fadeSec`
// while the tail fades out (equal power). See design §3-C2, §6.8.

export interface CrossfadeInput {
  /** end of audible content of A [s] */
  aContentEnd: number;
  aDuration: number;
  /** current media position of A [s] */
  aPosition: number;
  /** start of audible content of B [s] (0 if unknown) */
  bContentStart: number;
  fadeSec: number;
  /** effective gain of the player path for A (tap RMS / reference RMS) */
  alphaA: number;
  /** YTM loudness_db of A and B (null if unknown) */
  loudnessA: number | null;
  loudnessB: number | null;
}

export interface CrossfadePlan {
  /** A media time where the tail takes over */
  handoffMedia: number;
  fadeSec: number;
  /** tail gain right after the swap (matches what was audible) */
  gainSwitch: number;
  /** B intro PCM gain at the end of the fade */
  gainB: number;
  /** B media time the intro PCM starts from */
  introOffset: number;
}

/** Max level correction applied from loudness metadata (design: ±6 dB). */
export const MAX_LOUDNESS_CORRECTION_DB = 6;
/**
 * Minimum time between "now" and the handoff for a plan to be made [s].
 * Must cover the tail pre-roll (0.3 s) plus scheduling slack, and stay below the
 * controller's arming window (ARM_LEAD + 0.5 = 2 s) — a regression once made them equal.
 */
export const MIN_LEAD_SEC = 0.5;

/** YTM normalisation factor for a track with `loudness_db` L: it only attenuates. */
export const normalisation = (loudnessDb: number | null) =>
  loudnessDb == null ? 1 : Math.min(1, 10 ** (-loudnessDb / 20));

/**
 * Predicted player gain of B relative to A's measured gain (Phase 2 measurements:
 * loud tracks are turned down by their loudness_db, quiet ones are NOT turned up).
 * Clamped to ±6 dB.
 */
export const loudnessCorrection = (a: number | null, b: number | null) => {
  if (a == null || b == null) return 1;
  const ratio = normalisation(b) / normalisation(a);
  const max = 10 ** (MAX_LOUDNESS_CORRECTION_DB / 20);
  return Math.max(1 / max, Math.min(max, ratio));
};

/** Returns null when there is not enough time left to transition. */
export const planCrossfade = (input: CrossfadeInput): CrossfadePlan | null => {
  if (!(input.fadeSec > 0) || !(input.alphaA > 0)) return null;
  const end = Math.min(input.aContentEnd, input.aDuration);
  const fade = Math.min(input.fadeSec, Math.max(0, end - 1));
  const handoffMedia = end - fade;
  if (fade <= 0 || handoffMedia < input.aPosition + MIN_LEAD_SEC) return null;
  return {
    handoffMedia,
    fadeSec: fade,
    gainSwitch: input.alphaA,
    gainB: input.alphaA * loudnessCorrection(input.loudnessA, input.loudnessB),
    introOffset: Math.max(0, input.bContentStart),
  };
};

/** Equal-power fade curve sampled at `n` points (for setValueCurveAtTime). */
export const equalPowerCurve = (
  n: number,
  direction: 'in' | 'out',
  scale = 1,
) => {
  const curve = new Float32Array(Math.max(2, n));
  for (let i = 0; i < curve.length; i++) {
    const x = i / (curve.length - 1);
    curve[i] =
      scale *
      (direction === 'in'
        ? Math.sin((Math.PI / 2) * x)
        : Math.cos((Math.PI / 2) * x));
  }
  return curve;
};
