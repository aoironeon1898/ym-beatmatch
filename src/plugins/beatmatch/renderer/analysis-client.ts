// Runs track analysis in an inline Worker; falls back to the main thread if a Worker
// cannot be created (design §11 P16).
import { analyzeTrack, type AnalyzeInput } from '../analysis/analyze';
// oxlint-disable-next-line import/default -- Vite virtual module (inline worker)
import AnalysisWorker from '../analysis/worker?worker&inline';

import type { TrackAnalysis } from '../types';

type Reply =
  | { id: number; ok: true; result: TrackAnalysis }
  | { id: number; ok: false; error: string };

const TIMEOUT_MS = 15_000;

export class AnalysisClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (r: TrackAnalysis) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(private readonly log: (entry: Record<string, unknown>) => void) {
    try {
      this.worker = new AnalysisWorker({ name: 'beatmatch-analysis' });
      this.worker.onmessage = (e: MessageEvent<Reply>) => this.onReply(e.data);
      this.worker.onerror = (e) => {
        this.log({
          kind: 'analysis-worker',
          ok: false,
          error: String(e.message),
        });
        this.failAll(new Error('worker error'));
        this.worker?.terminate();
        this.worker = null;
      };
    } catch (error) {
      this.log({ kind: 'analysis-worker', ok: false, error: String(error) });
      this.worker = null;
    }
  }

  get usesWorker() {
    return this.worker !== null;
  }

  analyze(input: AnalyzeInput): Promise<TrackAnalysis> {
    if (!this.worker) return Promise.resolve(analyzeTrack(input));
    const id = this.nextId++;
    return new Promise<TrackAnalysis>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('analysis timeout'));
      }, TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.worker!.postMessage({ id, input }, [input.mono.buffer]);
    });
  }

  private onReply(reply: Reply) {
    const p = this.pending.get(reply.id);
    if (!p) return;
    this.pending.delete(reply.id);
    clearTimeout(p.timer);
    if (reply.ok) p.resolve(reply.result);
    else p.reject(new Error(reply.error));
  }

  private failAll(error: Error) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  dispose() {
    this.failAll(new Error('disposed'));
    this.worker?.terminate();
    this.worker = null;
  }
}
