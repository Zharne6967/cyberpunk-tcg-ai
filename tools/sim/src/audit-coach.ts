/**
 * Audit of the coach's tips: Strong bots play games with the meta lists of the sim (and your deck);
 * at decisions of both players the coach is asked the way the extension asks it (the player's own
 * information only) and its best move is checked:
 *
 *   idleGear      Gear put on a Legend that stays in the Legend area (no Go Solo) and gives it nothing
 *   redundant     Gear whose keyword (e.g. Blocker) the Unit already has, and no power
 *   noEffect      a Program or an ability after which nothing on the table changed
 *   losingAttack  an attack on a Unit in which yours is defeated and nothing is gained
 *   shortSearch   a search 4x longer finds a move clearly better (>= 5 points)
 *
 *   pnpm audit-coach --games 24 --per-game 10 --deck docs/ratings/johnny-royce-river.txt
 */
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { LocalEngine, createMatchState, createPlayerId, getEffectivePowerFromCatalog, type MatchState, type PlayerId } from "@tcg/cyberpunk-engine";
import { deckFromText, getCatalog, toEngineDeckList, type Deck } from "@cpai/core";
import { coachKey } from "@cpai/core/protocol";
import { coachAdviceFrom, coachSearch, coachWorld } from "../../../packages/ai/src/coach.ts";
import { decideBotCommand, ensureRegistry } from "../../../packages/ai/src/decide.ts";
import { actorOf, applyAction, legalActions, type Action } from "../../../packages/ai/src/ismcts/actions.ts";
import { KnowledgeTracker } from "../../../packages/ai/src/ismcts/determinize.ts";
import type { SimMeta } from "../../../packages/ai/src/external/sim-meta.ts";
import meta from "../../../data/meta/sim-meta.json" with { type: "json" };
import { describeState } from "./describe.ts";

type Check = "idleGear" | "redundant" | "noEffect" | "losingAttack" | "shortSearch";
interface Finding {
  check: Check;
  detail: string;
  game: string;
  table: string;
  tips: string;
}
interface Job {
  game: string;
  deckA: Deck;
  deckB: Deck;
  seed: string;
  perGame: number;
  coachIters: number;
}

const cat = () => getCatalog().engineCatalog;
const defOf = (s: MatchState, id: string) => cat().get(s.G.cardIndex[id]!.definitionId) as unknown as { name: string; type: string; keywords?: string[]; power?: number | null; rulesText?: string } | undefined;
const nameOf = (s: MatchState, id: string) => defOf(s, id)?.name ?? id;
const ids = (a: Action) => Object.values(a.args ?? {}).filter((v): v is string => typeof v === "string");

/** A fingerprint of everything on the table except your own hand, Eddies and trash. */
function tableSig(s: MatchState, me: string): string {
  const parts: string[] = [];
  for (const [pid, p] of Object.entries(s.G.players)) {
    const z = p.zones as unknown as Record<string, string[]>;
    for (const zone of ["field", "legendArea"]) for (const id of z[zone] ?? []) {
      const m = s.G.cardIndex[id]!.meta;
      parts.push(`${pid}:${zone}:${id}:${m.spent}:${m.faceDown}:${m.damage}:${m.attachedToId}:${getEffectivePowerFromCatalog(s, id, cat())}`);
    }
    parts.push(`${pid}:gigs:${p.gigArea.map((d) => `${d}=${s.G.gigDice[d as string]!.faceValue}`).join(",")}`);
    if (pid !== me) parts.push(`${pid}:hand${z.hand!.length}:trash${z.trash!.length}:deck${z.deck!.length}:eddies${p.eddies}`);
    else parts.push(`${pid}:deck${z.deck!.length}:hand${z.hand!.length}`);
  }
  parts.push(`effects:${s.G.activeEffects.map((e) => `${e.kind}:${e.targetCardId}:${e.powerModifier ?? ""}:${e.rule ?? ""}`).sort().join("|")}`);
  return parts.join(";");
}

/** Play on until the move is over (your forced steps, the rival letting it through); null if it does not settle. */
function settleMove(s: MatchState | null, me: PlayerId): MatchState | null {
  let cur: MatchState | null = s;
  for (let i = 0; cur && i < 12; i++) {
    const t = actorOf(cur);
    if (!t) return cur;
    const opts = legalActions(cur, t.pid);
    if (t.pid === me) {
      if (!cur.G.turnMetadata.pendingChoice && !cur.G.attackState) return cur;
      if (!opts.length) return cur;
      cur = applyAction(cur, t.pid, opts[0]!);
    } else {
      const pass = opts.find((o) => o.move === "passPhase") ?? opts.find((o) => o.move === "resolveAttack") ?? opts.find((o) => !["useBlocker", "playCard", "activateAbility", "callLegend"].includes(o.move)) ?? opts[0];
      if (!pass) return cur;
      cur = applyAction(cur, t.pid, pass);
    }
  }
  return cur;
}

function checks(state: MatchState, me: PlayerId, best: Action): { check: Check; detail: string }[] {
  const out: { check: Check; detail: string }[] = [];
  const played = best.move === "playCard" ? (best.args?.cardId as string | undefined) : undefined;
  const pdef = played ? defOf(state, played) : undefined;
  if (played && pdef?.type === "gear") {
    const host = ids(best).find((id) => id !== played && state.G.cardIndex[id]);
    if (host) {
      const h = state.G.cardIndex[host]!;
      const hdef = defOf(state, host);
      const text = (pdef.rulesText ?? "").replace(/\(Equip to[^)]*\)/i, "");
      if (h.zone === "legendArea" && !(hdef?.keywords ?? []).includes("goSolo") && !/legend/i.test(text))
        out.push({ check: "idleGear", detail: `${pdef.name} on ${hdef?.name} (Legend area, no Go Solo)` });
      const gk = pdef.keywords ?? [];
      const has = new Set([...(hdef?.keywords ?? []), ...state.G.activeEffects.filter((e) => (e.targetCardId as string) === host && e.rule).map((e) => e.rule as string)]);
      if (h.zone === "field" && gk.length && gk.every((k) => has.has(k)) && !(pdef.power ?? 0))
        out.push({ check: "redundant", detail: `${pdef.name} on ${hdef?.name}, which already has ${gk.join(", ")}` });
    }
  }
  if ((pdef && pdef.type === "program") || best.move === "activateAbility") {
    const after = settleMove(applyAction(state, me, best), me);
    if (after && tableSig(after, me) === tableSig(state, me)) out.push({ check: "noEffect", detail: `${best.move === "activateAbility" ? "ability of " : ""}${played ? pdef!.name : nameOf(state, ids(best)[0] ?? "")} changes nothing on the table` });
  }
  if (best.move === "attackUnit") {
    const [att, def] = [best.args?.attackerId as string, best.args?.targetId as string];
    const after = att && def ? settleMove(applyAction(state, me, best), me) : null;
    if (after) {
      const gone = (s: MatchState, id: string) => s.G.cardIndex[id]?.zone !== "field";
      const mine = (s: MatchState) => s.G.players[me as string]!;
      const gained = mine(after).gigArea.length > mine(state).gigArea.length || (mine(after).zones.hand as unknown[]).length > (mine(state).zones.hand as unknown[]).length;
      if (gone(after, att) && !gone(after, def) && !gained) out.push({ check: "losingAttack", detail: `${nameOf(state, att)} attacks ${nameOf(state, def)} and is defeated for nothing` });
    }
  }
  return out;
}

function runJob(job: Job): { findings: Finding[]; positions: number; decisions: number } {
  ensureRegistry();
  const p1 = createPlayerId("p1");
  const p2 = createPlayerId("p2");
  const engine = new LocalEngine(createMatchState({ players: [{ id: p1, name: "p1" }, { id: p2, name: "p2" }], catalog: cat(), deckLists: [toEngineDeckList(job.deckA, "p1"), toEngineDeckList(job.deckB, "p2")], seed: job.seed }));
  const trackers = { p1: new KnowledgeTracker(p1), p2: new KnowledgeTracker(p2) } as Record<string, KnowledgeTracker>;
  const findings: Finding[] = [];
  let positions = 0;
  let decisions = 0;
  let k = 0;
  for (let step = 0; step < 2500; step++) {
    const state = engine.getState();
    if (state.G.gameEnded) break;
    for (const t of Object.values(trackers)) t.observe(state);
    const turn = actorOf(state);
    if (!turn) break;
    const moves = legalActions(state, turn.pid);
    decisions++;
    // Ask the coach at some decisions with a real choice (spread over the game).
    if (state.G.gamePhase !== "setup" && moves.length > 1 && positions < job.perGame && (k++ % 3 === 0)) {
      positions++;
      const cw = coachWorld(state, turn.pid, trackers[turn.pid]!.ids(), `${job.seed}:w${step}`);
      const opts = { iterations: job.coachIters, timeMs: 600_000, seed: `${job.seed}:c${step}` };
      const short = coachSearch(cw, opts);
      const advice = coachAdviceFrom(cw, opts, [short]);
      const tips = advice.moves.map((m) => `${m.label} ${m.winRate === null ? "" : Math.round(m.winRate * 100) + "%"}`).join(" | ");
      const bestKey = advice.moves[0]?.key;
      const best = bestKey ? legalActions(cw.world, turn.pid).find((a) => coachKey(a.move, a.args) === bestKey) : undefined;
      const add = (check: Check, detail: string) => findings.push({ check, detail, game: job.game, table: describeState(cw.world, turn.pid as string), tips });
      if (best) for (const f of checks(cw.world, turn.pid, best)) add(f.check, f.detail);
      // A search four times longer on the same world: is the tip clearly worse than its best move?
      const deep = coachSearch(cw, { ...opts, iterations: job.coachIters * 4, seed: `${job.seed}:d${step}` });
      const mean = (st: { visits: number; value: number }) => (st.visits ? st.value / st.visits : 0);
      const deepBest = [...deep.stats].sort((a, b) => b.visits - a.visits)[0];
      const deepOfTip = deep.stats.find((s2) => s2.key === bestKey);
      if (deepBest && deepOfTip && deepBest.key !== bestKey && deepOfTip.visits >= 30 && mean(deepBest) - mean(deepOfTip) >= 0.05)
        add("shortSearch", `${advice.moves[0]!.label} ${Math.round(mean(deepOfTip) * 100)}% vs longer search ${coachAdviceFrom(cw, opts, [deep]).moves[0]?.label} ${Math.round(mean(deepBest) * 100)}%`);
    }
    const d = decideBotCommand(state, turn.pid, "ismcts-sim", `${job.seed}:${step}`, { remembered: trackers[turn.pid]!.ids() });
    const tries = d ? [d, ...(d.alternatives ?? [])] : [];
    let ok = false;
    for (const t of tries) if (engine.processCommand({ commandID: `c${step}`, move: t.move as never, input: t.args ? { args: t.args } : undefined }, turn.pid).success) {
      ok = true;
      break;
    }
    if (!ok) break;
  }
  return { findings, positions, decisions };
}

if (!isMainThread) {
  for (const job of workerData as Job[]) parentPort!.postMessage(runJob(job));
} else {
  const args: Record<string, string> = {};
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i]!;
    if (a.startsWith("--")) args[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1]!.startsWith("--") ? process.argv[++i]! : "true";
  }
  const seen = new Set<string>();
  const metaDecks: Deck[] = [...(meta as unknown as SimMeta).decks]
    .sort((a, b) => b.weight - a.weight)
    .filter((d) => (seen.has(d.legends.join()) ? false : (seen.add(d.legends.join()), true)))
    .slice(0, 8)
    .map((d, i) => ({ id: `meta-${i}`, name: d.name, legends: d.legends, main: d.main }));
  const mine = args.deck ? deckFromText(readFileSync(args.deck, "utf8"), { id: "yours" }) : null;
  const decks = mine ? [mine, ...metaDecks] : metaDecks;
  const games = Number(args.games ?? 24);
  const jobs: Job[] = [];
  for (let g = 0; g < games; g++) {
    const a = decks[g % decks.length]!;
    const b = metaDecks[(g * 3 + 1) % metaDecks.length]!;
    jobs.push({ game: `${a.name ?? a.id} vs ${b.name}`, deckA: g % 2 ? b : a, deckB: g % 2 ? a : b, seed: `${args.seed ?? "audit"}-${g}`, perGame: Number(args["per-game"] ?? 10), coachIters: Number(args.iters ?? 1500) });
  }
  const workers = Math.max(1, Math.min(Number(args.workers ?? cpus().length - 2), jobs.length));
  const chunks: Job[][] = Array.from({ length: workers }, () => []);
  jobs.forEach((j, i) => chunks[i % workers]!.push(j));
  const all: Finding[] = [];
  let positions = 0;
  const t0 = Date.now();
  await Promise.all(
    chunks.map(
      (chunk) =>
        new Promise<void>((resolve, reject) => {
          const w = new Worker(new URL(import.meta.url), { workerData: chunk, execArgv: process.execArgv });
          w.on("message", (r: { findings: Finding[]; positions: number }) => {
            all.push(...r.findings);
            positions += r.positions;
            process.stdout.write(r.findings.length ? "!" : ".");
          });
          w.on("error", reject);
          w.on("exit", () => resolve());
        }),
    ),
  );
  process.stdout.write("\n");
  const by = (c: Check) => all.filter((f) => f.check === c);
  const lines = [`# Coach audit (${new Date().toISOString().slice(0, 10)})`, "", `${games} games, ${positions} positions asked, coach ${args.iters ?? 1500} simulations, longer search 4x. ${((Date.now() - t0) / 1000).toFixed(0)} s.`, ""];
  for (const c of ["idleGear", "redundant", "noEffect", "losingAttack", "shortSearch"] as Check[]) lines.push(`- ${c}: ${by(c).length}`);
  for (const c of ["idleGear", "redundant", "noEffect", "losingAttack", "shortSearch"] as Check[]) {
    const fs = by(c);
    if (!fs.length) continue;
    lines.push("", `## ${c}`);
    for (const f of fs.slice(0, Number(args.examples ?? 6))) lines.push("", `**${f.detail}** (${f.game})`, `tips: ${f.tips}`, "```", f.table, "```");
  }
  const text = lines.join("\n");
  console.log(text.split("\n## ")[0]);
  if (args.out) writeFileSync(args.out, text + "\n");
}
