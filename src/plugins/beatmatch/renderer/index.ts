// Renderer entry: acquire the shared audio graph (core patch), check plugin conflicts,
// build the transition pipeline and guarantee the "mainGain = 1 when idle" invariant.
import { AnalysisClient } from './analysis-client';
import { ClockSync } from './clock-sync';
import { QueueWatcher } from './queue-watcher';
import { runSelfTest } from './self-test';
import { Tap } from './tap';
import { TrackStore } from './track-store';
import { TransitionController } from './transition-controller';
import { PcmVoice } from './voice';

import { decimationFactor } from '../analysis/preprocess';
import { IPC, type BeatmatchConfig, type BeatmatchMode } from '../types';

import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';

export interface AudioGraph {
  audioContext: AudioContext;
  mediaSource: MediaElementAudioSourceNode;
  mainGain: GainNode;
  mixBus: GainNode;
}

/** Plugins that fight beatmatch over the same job (design §11 P12, crossfade exclusion). */
export const CONFLICTING_PLUGINS = ['crossfade', 'skip-silences'] as const;

type State = {
  api: MusicPlayer | null;
  ctx: RendererContext<BeatmatchConfig> | null;
  graph: AudioGraph | null;
  mode: BeatmatchMode;
  config: BeatmatchConfig | null;
  tap: Tap | null;
  clock: ClockSync | null;
  controller: TransitionController | null;
  analysis: AnalysisClient | null;
  voices: PcmVoice[];
  /** true when beatmatch must not touch audio (conflict or init failure) */
  passive: boolean;
  passiveReason: string | null;
  onAudioCanPlay:
    | ((e: DocumentEventMap['peard:audio-can-play']) => void)
    | null;
};

const state: State = {
  api: null,
  ctx: null,
  graph: null,
  mode: 'bgm',
  config: null,
  tap: null,
  clock: null,
  controller: null,
  analysis: null,
  voices: [],
  passive: false,
  passiveReason: null,
  onAudioCanPlay: null,
};

const log = (entry: Record<string, unknown>) =>
  state.ctx?.ipc.send(IPC.log, entry);

/** Invariant (design §7): whenever beatmatch is idle or stopping, the player is at unity. */
export const resetMainGain = (graph: AudioGraph | null) => {
  if (!graph) return;
  const g = graph.mainGain.gain;
  g.cancelScheduledValues(0);
  g.setValueAtTime(1, graph.audioContext.currentTime);
};

const startPipeline = async (
  graph: AudioGraph,
  api: MusicPlayer,
  ctx: RendererContext<BeatmatchConfig>,
  fast: boolean,
) => {
  const video = document.querySelector('video');
  if (!video) throw new Error('no video element');
  const ac = graph.audioContext;
  const tap = new Tap(ac, graph.mediaSource, decimationFactor(ac.sampleRate));
  await tap.start();
  const clock = new ClockSync(ac, video, tap, () => api.getCurrentTime());
  clock.start();
  const getConfig = () => state.config!;
  const analysis = new AnalysisClient(log);
  const tracks = new TrackStore(
    ac,
    ctx.ipc.invoke,
    () => {
      const c = getConfig();
      const fade = Math.max(c.crossfadeSec, c.normalFadeSec);
      return { introSec: fade + c.handoffBudgetSec + 8, outroSec: fade + 12 };
    },
    log,
    (input) => analysis.analyze(input),
  );
  const tail = new PcmVoice(ac, graph.mixBus);
  const intro = new PcmVoice(ac, graph.mixBus);
  const controller = new TransitionController({
    graph,
    api,
    video,
    clock,
    queue: new QueueWatcher(),
    tracks,
    tail,
    intro,
    getConfig,
    log,
    fast,
  });
  Object.assign(state, {
    tap,
    clock,
    controller,
    analysis,
    voices: [tail, intro],
  });
  controller.start();
  log({
    kind: 'pipeline-init',
    ok: true,
    decimation: tap.decimation,
    fast,
    analysisWorker: analysis.usesWorker,
  });
};

const findConflicts = async () => {
  const conflicts: string[] = [];
  for (const id of CONFLICTING_PLUGINS) {
    if (await window.mainConfig.plugins.isEnabled(id)) conflicts.push(id);
  }
  return conflicts;
};

export const renderer = {
  async onPlayerApiReady(
    api: MusicPlayer,
    ctx: RendererContext<BeatmatchConfig>,
  ) {
    state.api = api;
    state.ctx = ctx;
    const config = await ctx.getConfig();
    state.mode = config.mode;
    state.config = config;
    const flags = ((await ctx.ipc.invoke(IPC.debugFlags)) ?? {}) as {
      fast?: boolean;
    };

    const conflicts = await findConflicts();
    if (conflicts.includes('crossfade')) {
      state.passive = true;
      state.passiveReason = 'crossfade-enabled';
    }

    state.onAudioCanPlay = (e) => {
      const { audioContext, mediaSource, mainGain, mixBus } = e.detail;
      if (!mediaSource || !mainGain || !mixBus) {
        // running without the core patch: never touch audio
        state.passive = true;
        state.passiveReason = 'core-patch-missing';
        log({ kind: 'renderer-init', ok: false, reason: state.passiveReason });
        return;
      }
      if (state.graph) return; // the same graph is re-announced for every track
      state.graph = { audioContext, mediaSource, mainGain, mixBus };
      resetMainGain(state.graph);
      log({
        kind: 'renderer-init',
        ok: true,
        sampleRate: audioContext.sampleRate,
        mode: state.mode,
        passive: state.passive,
        passiveReason: state.passiveReason,
        conflicts,
      });
      if (!state.passive) {
        startPipeline(state.graph, api, ctx, !!flags.fast).catch(
          (error: unknown) => {
            state.passive = true;
            state.passiveReason = 'init-failed';
            log({ kind: 'pipeline-init', ok: false, error: String(error) });
          },
        );
      }
      if (config.debugLog) {
        const graph = state.graph;
        runSelfTest(graph, api, ctx.ipc.invoke, log).catch((error: unknown) =>
          log({ kind: 'selftest', ok: false, reason: String(error) }),
        );
      }
    };
    document.addEventListener('peard:audio-can-play', state.onAudioCanPlay);
  },

  onConfigChange(config: BeatmatchConfig) {
    state.config = config;
    if (config.mode !== state.mode) {
      state.mode = config.mode;
      log({ kind: 'mode', mode: config.mode });
    }
  },

  stop() {
    if (state.onAudioCanPlay) {
      document.removeEventListener(
        'peard:audio-can-play',
        state.onAudioCanPlay,
      );
    }
    state.controller?.stop();
    state.clock?.stop();
    state.tap?.stop();
    for (const v of state.voices) v.dispose();
    state.analysis?.dispose();
    state.analysis = null;
    state.controller = null;
    state.clock = null;
    state.tap = null;
    state.voices = [];
    resetMainGain(state.graph);
    state.graph = null;
    state.onAudioCanPlay = null;
    state.api = null;
    state.ctx = null;
  },
};

/** Read-only view for later phases and debugging. */
export const getRendererState = () => state as Readonly<State>;
