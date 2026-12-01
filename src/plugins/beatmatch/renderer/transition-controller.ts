// Phase 2 transition controller: crossfade (rate 1) with A-tail PCM + B-intro PCM and a
// sample-aligned handoff back to the YTM player (design §3-C/C2/C3/F, §7, §8, ADR-0001).
//
// Invariants
//  - Everything audible that needs precision is scheduled on the AudioContext clock ahead
//    of time; timers only decide *when to schedule*, never *when it sounds*.
//  - Whenever we leave an audible phase (normally or by abort), mainGain returns to 1 and
//    playbackRate to 1. YTM playback itself is only driven by one nextVideo() per transition
//    and by seeks/rate nudges of the *muted* B.
import {
  equalPowerCurve,
  planCrossfade,
  type CrossfadePlan,
} from '../core/crossfade-plan';
import { handoffCommand } from '../core/handoff-control';
import { canMove, isAudible, type Phase } from '../core/phases';

import type { BeatmatchConfig } from '../types';
import type { ClockSync, MediaClock } from './clock-sync';
import type { AudioGraph } from './index';
import type { QueueWatcher } from './queue-watcher';
import type { TrackAudio, TrackStore } from './track-store';
import type { PcmVoice } from './voice';
import type { MusicPlayer } from '@/types/music-player';

const TICK_MS = 100;
/** start locking A this long before the handoff [s] */
const LOCK_LEAD = 6;
/** schedule the voices this long before the handoff [s] */
const ARM_LEAD = 1.5;
/** tail voice starts (silently) this long before the handoff [s] */
const TAIL_PREROLL = 0.3;
/** same-content swap length [s] */
const SWAP = 0.01;
/** min time between B locks [s] */
const LOCK_EVERY = 0.5;
/** consecutive A locks that must agree within this [s] */
const LOCK_AGREE = 0.001;
/** fetched vs played duration tolerance before assuming another version (P21) [s] */
const VERSION_TOLERANCE = 1.5; // player duration is integer seconds
const CURVE_POINTS = 128;
/** keep curves from sharing a timestamp with other automation events [s] */
const CURVE_GAP = 0.0005;
/** min time between A locks [s] */
const A_LOCK_EVERY = 0.3;

interface Deps {
  graph: AudioGraph;
  api: MusicPlayer;
  video: HTMLVideoElement;
  clock: ClockSync;
  queue: QueueWatcher;
  tracks: TrackStore;
  tail: PcmVoice;
  intro: PcmVoice;
  getConfig: () => BeatmatchConfig;
  log: (entry: Record<string, unknown>) => void;
  /** debug: jump near the end of every track to exercise transitions quickly */
  fast?: boolean;
}

interface Transition {
  aId: string;
  a: TrackAudio;
  bId: string | null;
  b: TrackAudio | null;
  plan: CrossfadePlan | null;
  aLocks: MediaClock[];
  lastALockAt: number;
  // scheduled (ctx time)
  handoffCtx: number;
  overlapEnd: number;
  introDeadline: number;
  nextCalledAt: number;
  // B handoff state
  bArrived: boolean;
  bArrivedId: string | null;
  bPlayingAt: number | null;
  bClock: MediaClock | null;
  bLockFails: number;
  lastLockAt: number;
  seeks: number;
  glides: number;
  stableSince: number | null;
  alphaRampEnd: number;
  introFadedOut: boolean;
  lastDeltaMs: number | null;
}

export class TransitionController {
  private phase: Phase = 'idle';
  private t: Transition | null = null;
  private currentId: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private selfSeekUntil = 0;
  private expectingTrackChange = false;
  private fastSkipped = new Set<string>();
  private readonly listeners: [EventTarget, string, EventListener][] = [];

  constructor(private readonly d: Deps) {}

  get state() {
    return { phase: this.phase, currentId: this.currentId, transition: this.t };
  }

  start() {
    const on = (target: EventTarget, type: string, fn: EventListener) => {
      target.addEventListener(type, fn);
      this.listeners.push([target, type, fn]);
    };
    on(document, 'videodatachange', ((e: CustomEvent<{ name?: string }>) => {
      if (e.detail?.name === 'dataloaded') this.onTrackLoaded();
    }) as EventListener);
    on(this.d.video, 'seeking', () => this.onSeeking());
    on(this.d.video, 'playing', () => this.onPlaying());
    this.d.queue.watch(() => this.onQueueChange());
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.onTrackLoaded();
  }

  stop() {
    this.recover('plugin-stop');
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const [target, type, fn] of this.listeners)
      target.removeEventListener(type, fn);
    this.listeners.length = 0;
    this.d.queue.unwatch();
  }

  // ---------------------------------------------------------------- helpers

  private now() {
    return this.d.graph.audioContext.currentTime;
  }

  private move(to: Phase, why?: string) {
    if (this.phase === to) return;
    if (!canMove(this.phase, to)) {
      this.d.log({ kind: 'phase-violation', from: this.phase, to, why });
      if (to !== 'recovering' && to !== 'idle') return;
    }
    this.phase = to;
  }

  private fadeSec() {
    const c = this.d.getConfig();
    return c.mode === 'bgm' ? c.crossfadeSec : c.normalFadeSec;
  }

  /** Position inside the current track. NOT video.currentTime (gapless timeline). */
  private mediaNow() {
    return this.d.api.getCurrentTime();
  }

  /** Track duration from the player (integer seconds). */
  private trackDuration() {
    return this.d.api.getDuration();
  }

  /** Seconds buffered ahead of the playhead (debug). */
  private bufferedAhead() {
    const v = this.d.video;
    for (let i = 0; i < v.buffered.length; i++) {
      if (
        v.buffered.start(i) <= v.currentTime &&
        v.currentTime <= v.buffered.end(i)
      ) {
        return +(v.buffered.end(i) - v.currentTime).toFixed(2);
      }
    }
    return 0;
  }

  private playingId() {
    return this.d.api.getVideoData()?.video_id ?? null;
  }

  private setMainGain(value: number, at: number, ramp: number) {
    const g = this.d.graph.mainGain.gain;
    g.cancelScheduledValues(at);
    g.setValueAtTime(g.value, at);
    g.linearRampToValueAtTime(value, at + ramp);
  }

  private resetPlayer() {
    const now = this.now();
    this.setMainGain(1, now, 0.05);
    if (this.d.video.playbackRate !== 1) this.d.video.playbackRate = 1;
  }

  /** Seek to a track-relative position by shifting the element's (gapless) timeline. */
  private selfSeek(to: number) {
    this.selfSeekUntil = performance.now() + 400;
    const shift = to - this.mediaNow();
    this.d.video.currentTime += shift;
    this.d.clock.shift(shift);
  }

  // ---------------------------------------------------------------- events

  private onTrackLoaded() {
    const id = this.playingId();
    if (!id) return;

    if (this.t && isAudible(this.phase) && this.expectingTrackChange) {
      // our own nextVideo(): this is B arriving
      this.expectingTrackChange = false;
      this.t.bArrived = true;
      this.t.bArrivedId = id;
      this.currentId = id;
      this.d.clock.reset();
      return;
    }
    if (id === this.currentId) return;

    if (isAudible(this.phase)) this.recover('track-changed-by-user');
    else this.cancel();
    this.currentId = id;
    this.d.clock.reset();
    this.prepare(id).catch((error: unknown) => this.onPrepareError(error));
  }

  private onPlaying() {
    if (this.t?.bArrived && this.t.bPlayingAt == null) {
      this.t.bPlayingAt = this.now();
      this.d.log({
        kind: 'b-playing',
        latencyMs: Math.round((this.t.bPlayingAt - this.t.nextCalledAt) * 1000),
        id: this.t.bArrivedId,
      });
    }
  }

  private onSeeking() {
    if (performance.now() < this.selfSeekUntil) return;
    this.d.clock.reset();
    if (isAudible(this.phase)) this.recover('user-seek');
    else if (this.phase === 'armed') this.disarm('user-seek');
  }

  private onQueueChange() {
    if (this.phase !== 'ready' && this.phase !== 'preparing') return;
    const next = this.d.queue.snapshot(this.currentId)?.nextVideoId ?? null;
    if (this.t && next !== this.t.bId && this.currentId) {
      this.prepare(this.currentId).catch((error: unknown) =>
        this.onPrepareError(error),
      );
    }
  }

  // ---------------------------------------------------------------- prepare

  private onPrepareError(error: unknown) {
    this.d.log({ kind: 'error', where: 'prepare', error: String(error) });
    this.t = null;
    if (!isAudible(this.phase)) this.phase = 'idle';
  }

  private async prepare(aId: string) {
    this.cancel();
    this.move('preparing');
    const snap = this.d.queue.snapshot(aId);
    if (snap?.repeatMode === 'ONE') {
      this.d.log({ kind: 'skip', reason: 'repeat-one', aId });
      this.move('idle');
      return;
    }
    const next = snap?.nextVideoId ?? null;
    const bId = next && next !== aId ? next : null;
    this.d.tracks.retainOnly([aId, bId]);

    const a = await this.d.tracks.ensure(aId);
    if (this.currentId !== aId || this.phase !== 'preparing') return;
    if (!a) {
      this.d.log({ kind: 'skip', reason: 'a-unavailable', aId });
      this.move('idle');
      return;
    }
    if (
      this.trackDuration() > 0 &&
      Math.abs(a.durationSec - this.trackDuration()) > VERSION_TOLERANCE
    ) {
      this.d.log({
        kind: 'skip',
        reason: 'a-version-mismatch',
        aId,
        fetchedSec: +a.durationSec.toFixed(2),
        playingSec: this.trackDuration(),
      });
      this.move('idle');
      return;
    }

    let b: TrackAudio | null = null;
    if (bId) {
      b = await this.d.tracks.ensure(bId);
      if (this.currentId !== aId || this.phase !== 'preparing') return;
      if (
        b &&
        snap?.nextLengthSec != null &&
        Math.abs(b.durationSec - snap.nextLengthSec) > VERSION_TOLERANCE + 1
      ) {
        this.d.log({
          kind: 'b-version-mismatch',
          bId,
          fetchedSec: b.durationSec,
          listedSec: snap.nextLengthSec,
        });
        b = null;
      }
    }

    this.t = {
      aId,
      a,
      bId,
      b,
      plan: null,
      aLocks: [],
      lastALockAt: 0,
      handoffCtx: 0,
      overlapEnd: 0,
      introDeadline: 0,
      nextCalledAt: 0,
      bArrived: false,
      bArrivedId: null,
      bPlayingAt: null,
      bClock: null,
      bLockFails: 0,
      lastLockAt: 0,
      seeks: 0,
      glides: 0,
      stableSince: null,
      alphaRampEnd: 0,
      introFadedOut: false,
      lastDeltaMs: null,
    };
    this.move('ready');
    this.d.log({
      kind: 'ready',
      aId,
      bId,
      bPcm: !!b,
      contentEnd: +a.contentEnd.toFixed(2),
    });

    if (this.d.fast && !this.fastSkipped.has(aId)) {
      this.fastSkipped.add(aId);
      const target = a.contentEnd - this.fadeSec() - 12;
      if (target > this.mediaNow() + 5) this.selfSeek(target);
    }
  }

  /** Drop a non-audible plan. */
  private cancel() {
    if (this.phase === 'armed') this.disarm('cancel');
    this.t = null;
    if (!isAudible(this.phase) && this.phase !== 'recovering')
      this.phase = 'idle';
  }

  private disarm(reason: string) {
    this.d.tail.release();
    this.d.intro.release();
    this.resetPlayer();
    if (this.t) {
      this.t.plan = null;
      this.t.aLocks = [];
    }
    this.move('ready', reason);
    this.d.log({ kind: 'disarm', reason });
  }

  // ---------------------------------------------------------------- tick

  private lastHeartbeat = 0;

  private tick() {
    const t = this.t;
    const nowMs = performance.now();
    if (this.d.getConfig().debugLog && nowMs - this.lastHeartbeat > 2000) {
      this.lastHeartbeat = nowMs;
      const v = this.d.video;
      this.d.log({
        kind: 'heartbeat',
        phase: this.phase,
        hasPlan: !!t,
        currentId: this.currentId,
        media: +this.mediaNow().toFixed(2),
        duration: this.trackDuration(),
        timeline: +v.currentTime.toFixed(2),
        paused: v.paused,
        seeking: v.seeking,
        sameVideo: document.querySelector('video') === v,
      });
    }
    if (!t) return;
    try {
      if (this.phase === 'ready') this.tickReady(t);
      else if (this.phase === 'armed') this.tickArmed(t);
      else if (this.phase === 'overlap' || this.phase === 'introSolo')
        this.tickHandoff(t);
    } catch (error) {
      this.d.log({ kind: 'error', where: this.phase, error: String(error) });
      this.recover('exception');
    }
  }

  private tickReady(t: Transition) {
    const v = this.d.video;
    if (v.paused || v.seeking) return;
    const fade = this.fadeSec();
    if (!(fade > 0)) return;
    const handoffMedia = t.a.contentEnd - Math.min(fade, t.a.contentEnd - 1);
    const pos = this.mediaNow();
    if (pos < handoffMedia - LOCK_LEAD) return;

    const now = this.now();
    if (now - t.lastALockAt < A_LOCK_EVERY) return;
    t.lastALockAt = now;
    const lock = this.d.clock.lock(t.a.outro.ref);
    if (lock) t.aLocks.push(lock);
    else if (this.d.getConfig().debugLog) {
      this.d.log({
        kind: 'a-lock-miss',
        media: +pos.toFixed(2),
        ...this.d.clock.lastFailure,
      });
    }
    const last = t.aLocks.slice(-2);
    const agreed =
      last.length === 2 && Math.abs(last[0].c - last[1].c) < LOCK_AGREE;
    const timeToHandoff = handoffMedia - pos;
    if (!agreed && timeToHandoff > ARM_LEAD) return;
    if (!agreed) {
      this.d.log({
        kind: 'skip',
        reason: 'a-lock-failed',
        aId: t.aId,
        locks: t.aLocks.length,
      });
      this.t = null;
      this.move('idle');
      return;
    }
    if (timeToHandoff > ARM_LEAD + 0.5) return; // keep refining until close

    const clock = last[1];
    const plan = planCrossfade({
      aContentEnd: t.a.contentEnd,
      aDuration: t.a.durationSec,
      aPosition: pos,
      bContentStart: t.b?.contentStart ?? 0,
      fadeSec: fade,
      alphaA: clock.alpha,
      loudnessA: t.a.loudnessDb,
      loudnessB: t.b?.loudnessDb ?? null,
    });
    if (!plan) {
      this.d.log({
        kind: 'skip',
        reason: 'no-plan',
        aId: t.aId,
        timeToHandoff: +timeToHandoff.toFixed(3),
        alphaA: clock.alpha,
      });
      this.t = null;
      this.move('idle');
      return;
    }
    this.arm(t, plan, clock);
  }

  private arm(t: Transition, plan: CrossfadePlan, clock: MediaClock) {
    const { tail, intro } = this.d;
    t.plan = plan;
    const h = clock.c + plan.handoffMedia;
    t.handoffCtx = h;
    t.overlapEnd = h + SWAP + plan.fadeSec;

    // A tail: same content as the player, sample-aligned, silent until the swap
    tail.load(t.a.outro.buffer, t.a.outro.start);
    tail.startAt(h - TAIL_PREROLL, plan.handoffMedia - TAIL_PREROLL);
    const tg = tail.gain.gain;
    tg.cancelScheduledValues(0);
    tg.setValueAtTime(0, this.now());
    tg.setValueAtTime(0, h);
    tg.linearRampToValueAtTime(plan.gainSwitch, h + SWAP);
    tg.setValueCurveAtTime(
      equalPowerCurve(CURVE_POINTS, 'out', plan.gainSwitch),
      h + SWAP + CURVE_GAP,
      plan.fadeSec,
    );
    tail.stopAt(t.overlapEnd + 0.05);

    // player: swap out
    const mg = this.d.graph.mainGain.gain;
    mg.cancelScheduledValues(0);
    mg.setValueAtTime(1, this.now());
    mg.setValueAtTime(1, h);
    mg.linearRampToValueAtTime(0, h + SWAP);

    // B intro PCM (if available): fades in from its content start
    if (t.b) {
      intro.load(t.b.intro.buffer, t.b.intro.start);
      intro.startAt(h + SWAP, plan.introOffset);
      const ig = intro.gain.gain;
      ig.cancelScheduledValues(0);
      ig.setValueAtTime(0, this.now());
      ig.setValueCurveAtTime(
        equalPowerCurve(CURVE_POINTS, 'in', plan.gainB),
        h + SWAP,
        plan.fadeSec,
      );
      t.introDeadline = intro.ctxTimeOf(intro.mediaEnd) - 2;
    }
    this.move('armed');
    this.d.log({
      kind: 'armed',
      aId: t.aId,
      bId: t.bId,
      inSec: +(h - this.now()).toFixed(3),
      fadeSec: plan.fadeSec,
      alphaA: +plan.gainSwitch.toFixed(4),
      gainB: +plan.gainB.toFixed(4),
      lockPeak: +clock.peak.toFixed(4),
    });
  }

  private tickArmed(t: Transition) {
    if (this.now() < t.handoffCtx + 0.03) return;
    // the swap has happened on the audio clock; now let YTM move on to B (muted)
    this.expectingTrackChange = true;
    t.nextCalledAt = this.now();
    this.move('overlap');
    this.d.api.nextVideo();
  }

  // ---------------------------------------------------------------- B handoff

  private tickHandoff(t: Transition) {
    const now = this.now();
    if (this.phase === 'overlap' && now >= t.overlapEnd) this.move('introSolo');

    // no B PCM: just fade the player in once B plays
    if (!t.b) {
      if (t.bPlayingAt != null)
        this.finishFadeIn(t, Math.max(1, t.overlapEnd - now), 'no-b-pcm');
      else if (now > t.overlapEnd + 15) this.recover('b-never-arrived');
      return;
    }

    // B late: intro PCM is running out
    if (t.bPlayingAt == null) {
      if (now >= t.introDeadline && !t.introFadedOut) {
        t.introFadedOut = true;
        const g = this.d.intro.gain.gain;
        g.cancelScheduledValues(now);
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(0, now + 2);
        this.d.log({
          kind: 'b-late',
          waitedSec: +(now - t.nextCalledAt).toFixed(2),
        });
      }
      if (now > t.introDeadline + 15) this.recover('b-never-arrived');
      return;
    }
    if (t.introFadedOut) {
      this.finishFadeIn(t, 0.3, 'b-late');
      return;
    }

    // wrong version / unexpected track: no sample alignment possible
    if (t.bArrivedId !== t.bId) {
      this.blindSwitch(t, 'b-id-mismatch');
      return;
    }
    if (this.d.video.paused && now - (t.bPlayingAt ?? now) > 1) {
      this.recover('paused-during-handoff');
      return;
    }
    if (now - t.lastLockAt < LOCK_EVERY) return;
    t.lastLockAt = now;

    const lock = this.d.clock.lock(t.b.intro.ref);
    if (!lock) {
      t.bLockFails++;
      if (this.d.getConfig().debugLog) {
        this.d.log({
          kind: 'b-lock-miss',
          fails: t.bLockFails,
          ...this.d.clock.lastFailure,
        });
      }
      // give up only when the intro PCM is about to run out (not after N misses: the
      // first misses after B starts are expected while the clock warms up)
      if (this.now() >= t.introDeadline - 3)
        this.blindSwitch(t, 'b-lock-failed');
      return;
    }
    t.bLockFails = 0;
    if (!t.bClock) this.applyAlpha(t, lock.alpha, now);
    t.bClock = lock;

    const delta = this.d.intro.positionAt(now) - (now - lock.c);
    t.lastDeltaMs = +(delta * 1000).toFixed(3);
    if (Math.abs(delta) <= 0.0015) t.stableSince ??= now;
    else t.stableSince = null;

    const cmd = handoffCommand({
      delta,
      seeksDone: t.seeks,
      gliding: this.d.intro.isGliding(now),
      stableSince: t.stableSince,
      now,
      overlapEnd: Math.max(t.overlapEnd, t.alphaRampEnd),
      deadline: t.introDeadline,
    });
    if (this.d.getConfig().debugLog) {
      this.d.log({
        kind: 'handoff-step',
        sinceB: +(now - (t.bPlayingAt ?? now)).toFixed(2),
        deltaMs: t.lastDeltaMs,
        action: cmd.action,
        glideSec: cmd.action === 'glide' ? +cmd.duration.toFixed(2) : undefined,
        seeks: t.seeks,
        peak: +lock.peak.toFixed(3),
        wide: this.d.clock.lastWide,
        buffered: this.bufferedAhead(),
      });
    }
    switch (cmd.action) {
      case 'seek':
        t.seeks++;
        t.stableSince = null;
        this.selfSeek(this.mediaNow() + cmd.by);
        break;
      case 'glide':
        t.glides++;
        t.stableSince = null;
        // a few ms ahead so the k-rate automation lands on time
        this.d.intro.glide(now + 0.02, cmd.by, cmd.duration);
        break;
      case 'hold':
        break;
      case 'switch':
        this.coherentSwitch(t, cmd.forced);
        break;
    }
  }

  /** Bring the intro PCM to the measured player level before the coherent swap. */
  private applyAlpha(t: Transition, alphaB: number, now: number) {
    const start = Math.max(now, t.overlapEnd) + 0.02;
    const g = this.d.intro.gain.gain;
    g.setValueAtTime(t.plan!.gainB, start);
    g.linearRampToValueAtTime(alphaB, start + 1);
    t.alphaRampEnd = start + 1;
    this.d.log({
      kind: 'alpha-b',
      alphaB: +alphaB.toFixed(4),
      gainB: +t.plan!.gainB.toFixed(4),
    });
  }

  /** Same-content swap: linear, amplitudes sum to one (design §6.8). */
  private coherentSwitch(t: Transition, forced: boolean) {
    const at = this.now() + 0.05;
    const dur = forced ? 0.03 : 0.02;
    const ig = this.d.intro.gain.gain;
    ig.cancelScheduledValues(at);
    ig.setValueAtTime(ig.value, at);
    ig.linearRampToValueAtTime(0, at + dur);
    const mg = this.d.graph.mainGain.gain;
    mg.cancelScheduledValues(at);
    mg.setValueAtTime(0, at);
    mg.linearRampToValueAtTime(1, at + dur);
    this.d.intro.stopAt(at + dur + 0.05);
    this.finish(t, forced ? 'forced' : 'converged', at + dur + 0.1);
  }

  /** Uncorrelated swap (other version / no lock): short equal-power crossfade. */
  private blindSwitch(t: Transition, reason: string) {
    const at = Math.max(this.now() + 0.05, t.overlapEnd);
    const dur = 0.3;
    const ig = this.d.intro.gain.gain;
    const from = Math.max(ig.value, 1e-4);
    ig.cancelScheduledValues(at);
    ig.setValueCurveAtTime(equalPowerCurve(32, 'out', from), at, dur);
    const mg = this.d.graph.mainGain.gain;
    mg.cancelScheduledValues(at);
    mg.setValueCurveAtTime(equalPowerCurve(32, 'in', 1), at, dur);
    this.d.intro.stopAt(at + dur + 0.05);
    this.finish(t, `blind:${reason}`, at + dur + 0.1);
  }

  private finishFadeIn(t: Transition, dur: number, result: string) {
    const at = this.now() + 0.02;
    const mg = this.d.graph.mainGain.gain;
    mg.cancelScheduledValues(at);
    mg.setValueCurveAtTime(equalPowerCurve(64, 'in', 1), at, dur);
    this.d.intro.stopAt(at + dur);
    this.finish(t, result, at + dur + 0.1);
  }

  private finish(t: Transition, result: string, doneAt: number) {
    this.move('finishing');
    if (this.d.video.playbackRate !== 1) this.d.video.playbackRate = 1;
    this.d.log({
      kind: 'transition',
      result,
      aId: t.aId,
      bId: t.bId,
      arrivedId: t.bArrivedId,
      fadeSec: t.plan?.fadeSec,
      bLatencyMs:
        t.bPlayingAt != null
          ? Math.round((t.bPlayingAt - t.nextCalledAt) * 1000)
          : null,
      seeks: t.seeks,
      glides: t.glides,
      deltaAtSwitchMs: t.lastDeltaMs,
      switchAfterOverlapSec: +(doneAt - t.overlapEnd).toFixed(2),
    });
    const ms = Math.max(0, (doneAt - this.now()) * 1000);
    setTimeout(() => {
      if (this.phase !== 'finishing') return;
      this.d.tail.release();
      this.d.intro.release();
      // invariant: player at unity once we are done
      const g = this.d.graph.mainGain.gain;
      g.cancelScheduledValues(0);
      g.setValueAtTime(1, this.now());
      this.t = null;
      this.move('idle');
      if (this.currentId) {
        this.prepare(this.currentId).catch((error: unknown) =>
          this.onPrepareError(error),
        );
      }
    }, ms + 50);
  }

  // ---------------------------------------------------------------- abort

  recover(reason: string) {
    if (this.phase === 'idle' && !this.t) return;
    const wasAudible = isAudible(this.phase) || this.phase === 'armed';
    this.move('recovering', reason);
    this.d.tail.abort();
    this.d.intro.abort();
    this.resetPlayer();
    this.expectingTrackChange = false;
    if (wasAudible) this.d.log({ kind: 'recover', reason, aId: this.t?.aId });
    this.t = null;
    this.move('idle');
  }
}
