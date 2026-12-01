// Analysis worker (inlined as a Blob by Vite: `?worker&inline`). Message protocol:
//   in:  { id, input: AnalyzeInput }      (input.mono is transferred)
//   out: { id, ok: true, result } | { id, ok: false, error }
import { analyzeTrack, type AnalyzeInput } from './analyze';

interface Request {
  id: number;
  input: AnalyzeInput;
}

self.onmessage = (event: MessageEvent<Request>) => {
  const { id, input } = event.data;
  try {
    const result = analyzeTrack(input);
    self.postMessage({ id, ok: true, result });
  } catch (error) {
    self.postMessage({ id, ok: false, error: String(error) });
  }
};
