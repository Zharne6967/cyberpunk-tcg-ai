/** One slice of the coach's search (Web Worker started by the offscreen page): its own seed, the same world. */
import { coachSearch, type CoachOptions, type CoachWorld } from "../../packages/ai/src/coach.ts";

const ctx = self as unknown as {
  onmessage: ((e: { data: { id: number; cw: CoachWorld; opts: CoachOptions } }) => void) | null;
  postMessage(m: unknown): void;
};

ctx.onmessage = ({ data }) => {
  try {
    ctx.postMessage({ id: data.id, result: coachSearch(data.cw, data.opts) });
  } catch (err) {
    ctx.postMessage({ id: data.id, error: String((err as Error)?.message ?? err) });
  }
};
