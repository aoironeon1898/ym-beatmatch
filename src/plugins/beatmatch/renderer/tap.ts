// Tap on the player's pre-fader media source (design §3-D).
// Mono + block-average decimation (same as analysis/preprocess.toMonoDecimated) in an
// AudioWorklet, timestamped with render frames, kept in a short ring buffer.

export interface TapChunk {
  /** first input frame covered by data[0] */
  startFrame: number;
  data: Float32Array;
}

const processorSource = (name: string) => `
class BeatmatchTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.d = options.processorOptions.decimation;
    this.size = 1024;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.start = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const L = input[0];
    const R = input[1] || input[0];
    const d = this.d;
    for (let i = 0; i + d <= L.length; i += d) {
      if (this.n === 0) this.start = currentFrame + i;
      let s = 0;
      for (let k = 0; k < d; k++) s += L[i + k] + R[i + k];
      this.buf[this.n++] = s / (2 * d);
      if (this.n === this.size) {
        this.port.postMessage({ startFrame: this.start, data: this.buf }, [this.buf.buffer]);
        this.buf = new Float32Array(this.size);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor(${JSON.stringify(name)}, BeatmatchTap);
`;

const PROCESSOR = 'beatmatch-tap';
const loaded = new WeakSet<BaseAudioContext>();

export class Tap {
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private ring: TapChunk[] = [];
  private ringSamples = 0;

  constructor(
    private readonly ctx: AudioContext,
    private readonly source: AudioNode,
    readonly decimation: number,
    private readonly ringSec = 4,
  ) {}

  get rate() {
    return this.ctx.sampleRate / this.decimation;
  }

  async start() {
    if (!loaded.has(this.ctx)) {
      const url = URL.createObjectURL(
        new Blob([processorSource(PROCESSOR)], { type: 'text/javascript' }),
      );
      try {
        await this.ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      loaded.add(this.ctx);
    }
    this.node = new AudioWorkletNode(this.ctx, PROCESSOR, {
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { decimation: this.decimation },
    });
    this.node.port.onmessage = (e: MessageEvent<TapChunk>) => this.push(e.data);
    // keep the node pulled by the graph without making it audible
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0;
    this.source.connect(this.node);
    this.node.connect(this.sink).connect(this.ctx.destination);
  }

  private push(chunk: TapChunk) {
    this.ring.push(chunk);
    this.ringSamples += chunk.data.length;
    const max = this.ringSec * this.rate;
    while (
      this.ring.length > 1 &&
      this.ringSamples - this.ring[0].data.length > max
    ) {
      this.ringSamples -= this.ring.shift()!.data.length;
    }
  }

  /** Last `sec` seconds of tapped audio, or null if not enough yet. */
  latest(sec: number): { startTime: number; data: Float32Array } | null {
    const need = Math.round(sec * this.rate);
    if (this.ringSamples < need || this.ring.length === 0) return null;
    const all = new Float32Array(this.ringSamples);
    let offset = 0;
    for (const c of this.ring) {
      all.set(c.data, offset);
      offset += c.data.length;
    }
    const cut = this.ringSamples - need;
    const cutFrames = cut * this.decimation;
    const startFrame = this.ring[0].startFrame + cutFrames;
    return {
      startTime: startFrame / this.ctx.sampleRate,
      data: all.subarray(cut),
    };
  }

  clear() {
    this.ring = [];
    this.ringSamples = 0;
  }

  stop() {
    try {
      this.source.disconnect(this.node!);
    } catch {
      // already disconnected
    }
    this.node?.disconnect();
    this.sink?.disconnect();
    this.node = null;
    this.sink = null;
    this.clear();
  }
}
