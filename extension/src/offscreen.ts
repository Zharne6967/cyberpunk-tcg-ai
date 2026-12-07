/**
 * The coach's search on several processor cores: an extension page without a window (chrome.offscreen),
 * because the background service worker cannot start Web Workers. Each worker searches the same world
 * with its own seed; their root statistics are added up (root-parallel ISMCTS) into one piece of advice.
 */
import { coachAdviceFrom, type CoachOptions, type CoachWorld } from "../../packages/ai/src/coach.ts";
import type { SearchResult } from "../../packages/ai/src/ismcts/search.ts";

declare const chrome: any;

/** All the processor's threads but two (for the site and the browser), up to 16. */
const cores = Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 2));
let job = 0;
const waiting = new Map<number, { worker: number; resolve: (r: SearchResult) => void; reject: (e: Error) => void }>();
function start(i: number): Worker {
  const w = new Worker("search-worker.js");
  w.onmessage = (e: MessageEvent<{ id: number; result?: SearchResult; error?: string }>) => {
    const p = waiting.get(e.data.id);
    if (!p) return;
    waiting.delete(e.data.id);
    if (e.data.result) p.resolve(e.data.result);
    else p.reject(new Error(e.data.error ?? "search failed"));
  };
  // A worker that fails (e.g. out of memory) answers nothing: its searches fail and a new one takes its place.
  w.onerror = () => restart(i, "a search thread stopped");
  return w;
}
const workers = Array.from({ length: cores }, (_, i) => start(i));
function restart(i: number, why: string) {
  workers[i]!.terminate();
  for (const [id, p] of waiting)
    if (p.worker === i) {
      waiting.delete(id);
      p.reject(new Error(why));
    }
  workers[i] = start(i);
}

/** One worker's search; past the thinking time with a margin, that worker is replaced and its part dropped. */
function searchOn(i: number, cw: CoachWorld, opts: CoachOptions): Promise<SearchResult> {
  const id = ++job;
  return new Promise((resolve, reject) => {
    waiting.set(id, { worker: i, resolve, reject });
    workers[i]!.postMessage({ id, cw, opts });
    setTimeout(() => {
      if (waiting.has(id)) restart(i, "a search thread took too long");
    }, (opts.timeMs ?? 4000) + 8000);
  });
}

chrome.runtime.onMessage.addListener((msg: { type?: string; cw?: CoachWorld; opts?: CoachOptions }, _sender: unknown, send: (r: unknown) => void) => {
  if (msg?.type !== "offscreen-search" || !msg.cw || !msg.opts) return;
  const { cw, opts } = msg;
  const t0 = performance.now();
  Promise.allSettled(workers.map((_, i) => searchOn(i, cw, { ...opts, seed: `${opts.seed}-${i}` })))
    .then((settled) => {
      // The threads that finished (all of them, normally).
      const results = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      if (!results.length) throw (settled[0] as PromiseRejectedResult | undefined)?.reason ?? new Error("search failed");
      const t1 = performance.now();
      const advice = coachAdviceFrom(cw, opts, results);
      send({ ok: true, advice, cores: results.length, ms: { workers: Math.round(t1 - t0), merge: Math.round(performance.now() - t1) } });
    })
    .catch((err) => send({ ok: false, error: String((err as Error)?.message ?? err) }));
  return true;
});
