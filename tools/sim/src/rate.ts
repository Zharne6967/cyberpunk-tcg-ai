/**
 * How good is a deck against what people play on cyberpunk-tcg-sim.online: Strong bots play it against
 * the most played lists of the site's meta reports (data/meta/sim-meta.json), both seats, paired seeds.
 * The result per matchup and the expected win rate against the field (weighted by play share).
 *
 *   pnpm rate --deck my-deck.txt --top 10 --games 8
 *   pnpm rate --deck data/decks/x.json --bot ismcts-sim
 */
import { readFileSync } from "node:fs";
import { cpus } from "node:os";
import { Worker } from "node:worker_threads";
import { deckFromText, isDeckLegal, type Deck } from "@cpai/core";
import { STRATEGIES } from "@cpai/ai";
import type { SimMeta } from "../../../packages/ai/src/external/sim-meta.ts";
import meta from "../../../data/meta/sim-meta.json" with { type: "json" };
import type { MatchOutcome, MatchSpec } from "./match.ts";

const args: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!;
  if (a.startsWith("--")) args[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1]!.startsWith("--") ? process.argv[++i]! : "true";
}
const file = args.deck;
if (!file) throw new Error("--deck <file.txt|file.json>");
const text = readFileSync(file, "utf8");
const deck: Deck = file.endsWith(".json") ? (JSON.parse(text) as Deck) : deckFromText(text, { id: "rated" });
if (!isDeckLegal(deck)) throw new Error("The deck is not legal");
const bot = args.bot ?? "ismcts-sim";
if (!STRATEGIES[bot]) throw new Error(`Unknown bot ${bot}`);
const perMatchup = Math.max(2, Math.floor(Number(args.games ?? 8) / 2) * 2);

// The most played lists, one per Legend trio (the newest weekly list of a trio first).
const seen = new Set<string>();
const field = [...(meta as unknown as SimMeta).decks]
  .sort((a, b) => b.weight - a.weight)
  .filter((d) => {
    const k = d.legends.join("+");
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  })
  .slice(0, Number(args.top ?? 10));
const opponents: Deck[] = field.map((d, i) => ({ id: `meta-${i}`, name: d.name, legends: d.legends, main: d.main }));

const specs: (MatchSpec & { opp: number })[] = [];
opponents.forEach((o, i) => {
  for (let g = 0; g < perMatchup; g++)
    specs.push({ opp: i, deckA: deck, deckB: o, strategyA: bot, strategyB: bot, seed: `rate-${i}-${Math.floor(g / 2)}`, aSeat: g % 2 === 0 ? "p1" : "p2" });
});
const workers = Math.max(1, Math.min(Number(args.workers ?? Math.max(1, cpus().length - 2)), specs.length));
const chunks: MatchSpec[][] = Array.from({ length: workers }, () => []);
specs.forEach((s, i) => chunks[i % workers]!.push(s));
console.log(`${deck.name ?? "deck"}: ${opponents.length} meta lists x ${perMatchup} games, ${bot}, ${workers} threads`);
const outcomes: (MatchOutcome & { opp: number })[] = [];
const t0 = Date.now();
await Promise.all(
  chunks.map(
    (chunk) =>
      new Promise<void>((resolve, reject) => {
        const w = new Worker(new URL("./worker.ts", import.meta.url), { workerData: chunk, execArgv: process.execArgv });
        w.on("message", (m: { ok: boolean; outcome?: MatchOutcome; error?: string }) => {
          if (!m.ok) return console.error(m.error);
          const spec = specs.find((s) => s.seed === m.outcome!.seed && s.aSeat === m.outcome!.aSeat)!;
          outcomes.push({ ...m.outcome!, opp: spec.opp });
          process.stdout.write(m.outcome!.winner === "A" ? "W" : m.outcome!.winner === "B" ? "l" : ".");
        });
        w.on("error", reject);
        w.on("exit", () => resolve());
      }),
  ),
);
process.stdout.write("\n");
let weighted = 0;
let weights = 0;
const rows = field.map((d, i) => {
  const os = outcomes.filter((o) => o.opp === i);
  const wins = os.filter((o) => o.winner === "A").length;
  const rate = os.length ? wins / os.length : 0;
  weighted += rate * d.weight;
  weights += d.weight;
  return { name: d.name, share: d.share, wins, games: os.length, rate };
});
for (const r of rows) console.log(`  ${`${Math.round(r.rate * 100)}%`.padStart(4)}  ${r.wins}/${r.games}  ${r.name}${r.share ? `  (${r.share}% of decks)` : ""}`);
const all = outcomes.filter((o) => o.winner === "A").length;
console.log(`All: ${all}/${outcomes.length} = ${((all / Math.max(1, outcomes.length)) * 100).toFixed(1)}%; against the field (by play share): ${((weighted / Math.max(1e-9, weights)) * 100).toFixed(1)}%  ${((Date.now() - t0) / 1000).toFixed(0)} s`);
console.log(JSON.stringify({ rows, all, games: outcomes.length, field: weighted / Math.max(1e-9, weights) }));
