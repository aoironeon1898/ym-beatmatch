// Whole-track analysis (pure; runs in the worker and in tests). Produces TrackAnalysis.
/* oxlint-disable @stylistic/no-mixed-operators -- numeric DSP code; oxfmt removes the clarifying parentheses this rule asks for, so the two tools conflict */
import { fitGrid } from './grid-fit';
import { spectralFlux, type OnsetEnvelope } from './onset';
import { contentBounds, rms, toDb } from './preprocess';
import { foldBpm, mainTempo, tempoCandidates } from './tempo';

import { ANALYSIS_VERSION, type TrackAnalysis } from '../types';

/** Window tempo may differ from the global tempo by at most this fraction. */
const LOCAL_TEMPO_RANGE = 0.1;

/**
 * Tempo inside [from, to): ACF on that part of the envelope, octave chosen closest to
 * the global tempo (so a window does not flip to half/double time on its own).
 */
const localTempo = (
  o: OnsetEnvelope,
  from: number,
  to: number,
  globalBpm: number,
) => {
  const a = Math.max(0, Math.floor((from - o.offsetSec) / o.hopSec));
  const b = Math.min(o.env.length, Math.ceil((to - o.offsetSec) / o.hopSec));
  if (b - a < 64) return null;
  // only accept local candidates near the global tempo (or its octaves): windows with
  // triplet / dotted feels otherwise lock to 4:3 or 6:5 related tempi (Phase 3 runs)
  for (const c of tempoCandidates({ ...o, env: o.env.subarray(a, b) })) {
    let bpm = c.bpm;
    while (bpm < globalBpm / Math.SQRT2) bpm *= 2;
    while (bpm > globalBpm * Math.SQRT2) bpm /= 2;
    if (Math.abs(bpm / globalBpm - 1) <= LOCAL_TEMPO_RANGE) return bpm;
  }
  return null;
};

export interface AnalyzeInput {
  videoId: string;
  sourceItag: number;
  /** decimated mono signal */
  mono: Float32Array;
  rate: number;
}

export interface AnalyzeOptions {
  /** intro window length from content start [s] */
  introSec?: number;
  /** outro window length before content end [s] */
  outroSec?: number;
  /** intro/outro BPM agreement for `tempoStable` (fraction) */
  stableTolerance?: number;
  now?: () => number;
}

export const analyzeTrack = (
  input: AnalyzeInput,
  {
    introSec = 20,
    outroSec = 30,
    stableTolerance = 0.02,
    now = Date.now,
  }: AnalyzeOptions = {},
): TrackAnalysis => {
  const { mono, rate } = input;
  const durationSec = mono.length / rate;
  const bounds = contentBounds(mono, rate) ?? { start: 0, end: durationSec };

  const onset = spectralFlux(mono, rate);
  const candidates = tempoCandidates(onset);
  const globalBpm = mainTempo(candidates) ?? 0;

  const introTo = Math.min(bounds.end, bounds.start + introSec);
  const outroFrom = Math.max(bounds.start, bounds.end - outroSec);
  const signal = { x: mono, rate };
  const fitWindow = (from: number, to: number) => {
    if (!globalBpm) return null;
    const guess = localTempo(onset, from, to, globalBpm) ?? globalBpm;
    return fitGrid(onset, { from, to, bpmGuess: guess, signal });
  };
  const intro = fitWindow(bounds.start, introTo);
  const outro = fitWindow(outroFrom, bounds.end);

  const tempoStable =
    !!intro &&
    !!outro &&
    Math.abs(foldBpm(intro.bpm) / foldBpm(outro.bpm) - 1) <= stableTolerance;

  const windowDb = (from: number, to: number) =>
    toDb(rms(mono, Math.floor(from * rate), Math.floor(to * rate)));

  const confidences = [intro?.confidence ?? 0, outro?.confidence ?? 0];
  return {
    analysisVersion: ANALYSIS_VERSION,
    videoId: input.videoId,
    sourceItag: input.sourceItag,
    durationSec,
    globalBpm,
    bpmCandidates: candidates.map((c) => ({ bpm: c.bpm, score: c.score })),
    confidence: Math.min(...confidences),
    contentStart: bounds.start,
    contentEnd: bounds.end,
    intro,
    outro,
    loudness: {
      introDb: windowDb(bounds.start, introTo),
      outroDb: windowDb(outroFrom, bounds.end),
    },
    tempoStable,
    analyzedAt: now(),
  };
};
