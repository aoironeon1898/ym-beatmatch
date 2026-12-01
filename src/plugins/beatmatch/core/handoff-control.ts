// Control law that aligns the B intro PCM with YTM's (muted) B before the coherent swap
// (design §3-C3, §6.10, ADR-0001).
//
// Measured in Phase 2 (fast-mode runs):
//  - large seeks of YTM's B land within ~0 ms, but small seeks (~20 ms) barely move it
//    (likely Opus 20 ms packet granularity);
//  - playbackRate nudges on YTM's B act late (~1–1.5 s) and small ones had no effect,
//    and they degrade the correlation lock.
// So: coarse-correct YTM with seeks only for large errors, and remove the residual on
// OUR side by gliding the intro PCM's playbackRate (sample-accurate, instant), capped so
// the pitch change stays small (0.6 % ≈ 10 cents; Phase 3 found seek residuals of
// ~0.1 s on some streams, which 0.3 % could not absorb in time).

export interface HandoffInput {
  /** pos_PCM − pos_YTM [s]; positive = PCM is ahead */
  delta: number;
  seeksDone: number;
  /** a PCM glide is in progress */
  gliding: boolean;
  /** ctx time the error has been within tolerance since (null = not stable) */
  stableSince: number | null;
  now: number;
  /** ctx time the overlap (tail audible) ends; the swap must not happen before */
  overlapEnd: number;
  /** last ctx time the swap may happen (intro PCM runs out after this) */
  deadline: number;
}

export type HandoffCommand =
  | { action: 'seek'; by: number }
  | { action: 'glide'; by: number; duration: number }
  | { action: 'hold' }
  | { action: 'switch'; forced: boolean };

export const HANDOFF = {
  /**
   * |δ| above which YTM's B is seeked [s]. Seeks are only accurate to ~±0.1 s on some
   * streams (itag 251 in Phase 3 runs), so they are reserved for gross errors.
   */
  seekAbove: 0.15,
  maxSeeks: 2,
  /** |δ| considered aligned [s] */
  tolerance: 0.0015,
  /** must stay aligned this long before switching [s] */
  stableFor: 0.5,
  /** max |playbackRate − 1| of the PCM glide (0.6 % ≈ 10 cents) */
  maxGlideRate: 0.006,
  /** glide at least this long [s] */
  minGlideSec: 1,
  /** leave this much time before the deadline for verification [s] */
  verifySec: 1,
} as const;

export const handoffCommand = (input: HandoffInput): HandoffCommand => {
  const abs = Math.abs(input.delta);

  if (input.now >= input.deadline) return { action: 'switch', forced: true };
  if (input.gliding) return { action: 'hold' };

  if (abs > HANDOFF.seekAbove && input.seeksDone < HANDOFF.maxSeeks) {
    return { action: 'seek', by: input.delta };
  }
  if (abs > HANDOFF.tolerance) {
    const available = input.deadline - HANDOFF.verifySec - input.now;
    const ideal = Math.max(HANDOFF.minGlideSec, abs / HANDOFF.maxGlideRate);
    const duration = Math.max(0.2, Math.min(ideal, available));
    return { action: 'glide', by: input.delta, duration };
  }
  const stable =
    input.stableSince != null &&
    input.now - input.stableSince >= HANDOFF.stableFor;
  if (stable && input.now >= input.overlapEnd) {
    return { action: 'switch', forced: false };
  }
  return { action: 'hold' };
};
