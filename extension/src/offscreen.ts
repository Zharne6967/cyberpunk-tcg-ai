/**
 * The coach's search on several processor cores: an extension page without a window (chrome.offscreen),
 * because the background service worker cannot start Web Workers. Each worker searches the same world
 * with its own seed; their root statistics are added up (root-parallel ISMCTS) into one piece of advice.
 */
import { coachAdviceFrom, type CoachOptions, type CoachWorld } from "../../packages/ai/src/coach.ts";
import type { SearchResult } from "../../packages/ai/src/ismcts/search.ts";

declare const chrome: any;

const cores = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 2));
const workers = Array.from({ length: cores }, () => new Worker("search-worker.js"));
let job = 0;
const waiting = new Map<number, { resolve: (r: SearchResult) => void; reject: (e: Error) => void }>();
for (const w of workers)
  w.onmessage = (e: MessageEvent<{ id: number; result?: SearchResult; error?: string }>) => {
    const p = waiting.get(e.data.id);
    if (!p) return;
    waiting.delete(e.data.id);
    if (e.data.result) p.resolve(e.data.result);
    else p.reject(new Error(e.data.error ?? "search failed"));
  };

function searchOn(w: Worker, cw: CoachWorld, opts: CoachOptions): Promise<SearchResult> {
  const id = ++job;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    w.postMessage({ id, cw, opts });
  });
}

chrome.runtime.onMessage.addListener((msg: { type?: string; cw?: CoachWorld; opts?: CoachOptions }, _sender: unknown, send: (r: unknown) => void) => {
  if (msg?.type !== "offscreen-search" || !msg.cw || !msg.opts) return;
  const { cw, opts } = msg;
  const t0 = performance.now();
  Promise.all(workers.map((w, i) => searchOn(w, cw, { ...opts, seed: `${opts.seed}-${i}` })))
    .then((results) => {
      const t1 = performance.now();
      const advice = coachAdviceFrom(cw, opts, results);
      send({ ok: true, advice, cores, ms: { workers: Math.round(t1 - t0), merge: Math.round(performance.now() - t1) } });
    })
    .catch((err) => send({ ok: false, error: String((err as Error)?.message ?? err) }));
  return true;
});
