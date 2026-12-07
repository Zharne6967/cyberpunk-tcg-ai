import { SeededRNG, filterMatchView, getStreetCredForPlayer, type MatchState, type PlayerId } from "@tcg/cyberpunk-engine";
import { getCatalog } from "@cpai/core";
import { coachKey, type CoachAdvice, type CoachMove, type MatchView } from "@cpai/core/protocol";
import { actorOf, applyAction, legalActions, type Action } from "./ismcts/actions.ts";
import { determinize, informationSet } from "./ismcts/determinize.ts";
import { ismctsSearch, rankStats, type RootStat, type SearchResult } from "./ismcts/search.ts";
import { leadsToIdleGear } from "./ismcts/idle-gear.ts";
import { paymentVariants, withoutPayment } from "./ismcts/payment.ts";
import { RAW_EVAL } from "./ismcts/evaluation.ts";
import { ensureRegistry } from "./decide.ts";
import { buildNameIndex, labelAction } from "./labels.ts";

/**
 * Coach: the best move for a human seat, found by the same fair ISMCTS search the bots use, from that
 * player's information only. The server hands the player's browser one world sampled from their
 * information set (coachWorld); the browser searches it (coachAdvice) on the player's own processor.
 */

/** A complete game state that carries no more than what `viewer` knows. */
export interface CoachWorld {
  stateID: number;
  viewer: string;
  world: MatchState;
  /** Card instances the player saw earlier (their identities are already in the world). */
  remembered: string[];
}

/**
 * Sample the player's world: hidden identities (rival hand, both decks, face-down cards) are re-dealt
 * from the canonical multisets (determinize), the future randomness is re-seeded, and the instance ids
 * of every hidden card are shuffled among that owner's hidden cards. Ids are created in deck-list order,
 * so without that last step an id (and the real deck order of the id arrays) would give cards away.
 */
export function coachWorld(state: MatchState, viewer: PlayerId, remembered: Iterable<string>, seed: string): CoachWorld {
  const info = informationSet(state, viewer, remembered);
  const rng = new SeededRNG(seed);
  const world = determinize(state, info, rng);
  // Ids the player already sees on the table (also face-down Legends and Eddies) stay: the player's
  // moves refer to them. Only ids that never reach the player (decks, the rival's hand) are shuffled.
  const shown = new Set<string>();
  const scan = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(scan);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.instanceId === "string") shown.add(o.instanceId);
    for (const k in o) if (o[k] && typeof o[k] === "object") scan(o[k]);
  };
  scan(filterMatchView(state, viewer));
  const byOwner = new Map<string, string[]>();
  for (const [id, card] of Object.entries(world.G.cardIndex)) {
    if (info.stableIds.has(id) || info.rememberedInDeck.has(id) || shown.has(id)) continue;
    const list = byOwner.get(card.ownerId as string) ?? [];
    list.push(id);
    byOwner.set(card.ownerId as string, list);
  }
  const rename = new Map<string, string>();
  for (const ids of byOwner.values()) {
    const sorted = [...ids].sort();
    const shuffled = rng.shuffle([...sorted]);
    sorted.forEach((id, i) => rename.set(id, shuffled[i]!));
  }
  const json = JSON.stringify(world).replace(/"([^"\\]*)"/g, (m, s: string) => {
    const r = rename.get(s);
    return r === undefined ? m : `"${r}"`;
  });
  const keep = [...remembered].filter((id) => info.stableIds.has(id) || info.rememberedInDeck.has(id));
  return { stateID: state.ctx.stateID, viewer: viewer as string, world: JSON.parse(json) as MatchState, remembered: keep };
}

const viewOf = (s: MatchState, viewer: PlayerId) => filterMatchView(s, viewer) as unknown as MatchView;

function describe(s: MatchState, viewer: PlayerId, a: Action) {
  const view = viewOf(s, viewer);
  const l = labelAction(a.move, a.args, buildNameIndex(view), view);
  // Which trigger first: named by its card, as on the site's buttons.
  const pc = s.G.turnMetadata.pendingChoice as { type?: string; payload?: { options?: { triggerId: string; cardName: string }[] } } | undefined;
  const trigger = a.move === "resolveTrigger" && pc?.type === "chooseTrigger" ? pc.payload?.options?.find((o) => o.triggerId === (a.args as { triggerId?: string } | undefined)?.triggerId) : undefined;
  return trigger ? { ...l, label: `Resolve: ${trigger.cardName}` } : l;
}

/** Apply single-option steps (the search skips them too) until somebody has a real decision. */
function settle(s: MatchState, rand: () => number): MatchState {
  for (let guard = 0; guard < 50; guard++) {
    const turn = actorOf(s);
    if (!turn) return s;
    const actions = legalActions(s, turn.pid, turn.prompt, rand);
    if (actions.length !== 1) return s;
    const next = applyAction(s, turn.pid, actions[0]!);
    if (!next) return s;
    s = next;
  }
  return s;
}

// ---- Why: the table where the playouts end (the start of your next turn), averaged per first move.

/** What the explanation can talk about, measured on a playout's final position. */
function tableMeasures(viewer: string): (s: MatchState) => number[] {
  const catalog = getCatalog().engineCatalog;
  return (s) => {
    const rival = (s.ctx.playerIds as string[]).find((p) => p !== viewer) ?? viewer;
    const units = (pid: string) =>
      (s.G.players[pid]?.zones.field ?? []).filter((id) => {
        const t = catalog.get(s.G.cardIndex[id as string]?.definitionId ?? "")?.type;
        return t === "unit" || t === "legend";
      }).length;
    const me = s.G.players[viewer]!;
    return [
      me.gigArea.length,
      s.G.players[rival]?.gigArea.length ?? 0,
      getStreetCredForPlayer(s, viewer as PlayerId),
      getStreetCredForPlayer(s, rival as PlayerId),
      units(viewer),
      units(rival),
      me.zones.hand.length,
      me.zones.eddieArea.length,
      s.G.gameEnded && s.G.winnerId === viewer ? 1 : 0,
      s.G.gameEnded && s.G.winnerId === rival ? 1 : 0,
    ];
  };
}

const one = (x: number) => (Math.round(x * 10) / 10).toString();
const percent = (x: number) => `${Math.round(x * 100)}%`;

/**
 * Index into tableMeasures, which direction is good for you, the difference that counts as clear
 * (in the measure's own unit) and how to say it — official terms only.
 */
const WHY: { i: number; good: 1 | -1; clear: number; text: (a: string, b: string) => string; fmt: (x: number) => string }[] = [
  { i: 8, good: 1, clear: 0.06, fmt: percent, text: (a, b) => `You win the game before your next turn: ${a} (${b})` },
  { i: 9, good: -1, clear: 0.06, fmt: percent, text: (a, b) => `Your rival wins the game first: ${a} (${b})` },
  { i: 0, good: 1, clear: 0.35, fmt: one, text: (a, b) => `Your Gigs: ${a} (${b})` },
  { i: 1, good: -1, clear: 0.35, fmt: one, text: (a, b) => `Rival's Gigs: ${a} (${b})` },
  { i: 2, good: 1, clear: 1.5, fmt: one, text: (a, b) => `Your Street Cred: ${a} (${b})` },
  { i: 3, good: -1, clear: 1.5, fmt: one, text: (a, b) => `Rival's Street Cred: ${a} (${b})` },
  { i: 4, good: 1, clear: 0.35, fmt: one, text: (a, b) => `Units on your field: ${a} (${b})` },
  { i: 5, good: -1, clear: 0.35, fmt: one, text: (a, b) => `Units on the rival's field: ${a} (${b})` },
  { i: 6, good: 1, clear: 0.6, fmt: one, text: (a, b) => `Cards in your hand: ${a} (${b})` },
  { i: 7, good: 1, clear: 0.6, fmt: one, text: (a, b) => `Your Eddies: ${a} (${b})` },
];

/**
 * Up to two clear gains of the best move over the next option, and its clearest cost — values are the
 * averages over the simulations of each move (the next option's value in brackets).
 */
function explain(best: number[] | undefined, alt: number[] | undefined): CoachAdvice["why"] {
  if (!best || !alt) return [];
  const all = WHY.map((w) => ({ w, score: (w.good * (best[w.i]! - alt[w.i]!)) / w.clear }));
  let gains = all.filter((x) => x.score >= 1).sort((a, b) => b.score - a.score).slice(0, 2);
  // No clear gain: the largest smaller one, if any — a cost alone would not explain the choice.
  if (!gains.length) gains = all.filter((x) => x.score >= 0.5).sort((a, b) => b.score - a.score).slice(0, 1);
  const costs = gains.length ? all.filter((x) => x.score <= -1).sort((a, b) => a.score - b.score).slice(0, 1) : [];
  return [...gains, ...costs].map(({ w, score }) => ({ text: w.text(w.fmt(best[w.i]!), w.fmt(alt[w.i]!)), good: score > 0 }));
}

export interface CoachOptions {
  iterations: number;
  timeMs: number;
  seed: string;
  /** Rank only these moves (coachKey), e.g. the targets of an attack the player already declared on another site. */
  only?: string[];
}

/** One search of the player's world (several can run at once on different seeds and be merged: coachAdviceFrom). */
export function coachSearch(cw: CoachWorld, opts: CoachOptions): SearchResult {
  ensureRegistry();
  // Opening hand and first player: every playout plays both players' first two turns (the next turn alone
  // says little about a hand) and only the root options are compared (no deeper tree: more samples each).
  // The same for the Start Phase Gig roll: the die is rolled right away, so a tree below each die mixes
  // very different rolls and its averages drift between searches (coach audit, 2026-12-06).
  const setup = cw.world.G.gamePhase === "setup";
  const gigRoll = !RAW_EVAL && (cw.world.G.turnMetadata.pendingChoice as { type?: string } | undefined)?.type === "gainGig";
  return ismctsSearch(
    cw.world,
    cw.viewer as PlayerId,
    { iterations: opts.iterations, timeMs: opts.timeMs, ...(setup || gigRoll ? { maxDepth: 1, playout: { turns: 2, maxSteps: 400 } } : {}) },
    opts.seed,
    cw.remembered,
    tableMeasures(cw.viewer),
  );
}

/**
 * How a move is paid in our engine (it pays by itself: Eddies first, then a Legend without a {Spend} ability,
 * face-down ones in order): the Eddies and Legends the move spends, for the player to pick on the site.
 */
export function paymentOf(world: MatchState, viewer: PlayerId, a: Action): string | null {
  return paymentSourcesOf(world, viewer, a)?.text ?? null;
}

/** What a move spends: how many Eddies and which of your Legends (engine ids), and the same as text. */
export function paymentSourcesOf(world: MatchState, viewer: PlayerId, a: Action): { eddies: number; legendIds: string[]; text: string } | null {
  if (!["playCard", "callLegend", "goSolo", "activateAbility"].includes(a.move)) return null;
  const after = applyAction(world, viewer, a);
  if (!after) return null;
  const before = world.G.players[viewer as string]!;
  const now = after.G.players[viewer as string]!;
  const eddies = Math.max(0, (now.spentEddies ?? 0) - (before.spentEddies ?? 0));
  const legends: string[] = [];
  const legendIds: string[] = [];
  (before.zones.legendArea as string[]).forEach((id, i) => {
    const was = world.G.cardIndex[id]!;
    const is = after.G.cardIndex[id];
    if (was.meta.spent || !is?.meta.spent || is.zone !== "legendArea") return;
    // The Legend this move calls or uses for its own ability is not a payment (the chosen payment is).
    const args = JSON.stringify(withoutPayment(a.args) ?? {});
    if (args.includes(`"${id}"`) && a.move !== "playCard") return;
    legendIds.push(id);
    legends.push(was.meta.faceDown ? `face-down Legend ${i + 1}` : (getCatalog().engineCatalog.get(was.definitionId)?.name ?? "a Legend"));
  });
  const parts = [...(eddies ? [`${eddies} Eddie${eddies > 1 ? "s" : ""}`] : []), ...legends];
  return parts.length ? { eddies, legendIds, text: parts.join(" + ") } : null;
}

/** Root statistics of several searches added up; the measures are averaged by visits. */
function mergeRoot(results: SearchResult[]): RootStat[] {
  const byKey = new Map<string, RootStat>();
  for (const r of results)
    for (const st of r.stats) {
      const cur = byKey.get(st.key);
      if (!cur) {
        byKey.set(st.key, { ...st, ...(st.measures ? { measures: [...st.measures] } : {}) });
        continue;
      }
      if (st.measures && st.visits) {
        const m = cur.measures;
        cur.measures = m && cur.visits ? m.map((x, i) => (x * cur.visits + (st.measures![i] ?? 0) * st.visits) / (cur.visits + st.visits)) : [...st.measures];
      }
      cur.visits += st.visits;
      cur.value += st.value;
    }
  return [...byKey.values()];
}

/** Search the player's world: the 3 best moves with estimated win chances, and the rest of the turn's plan. */
export function coachAdvice(cw: CoachWorld, opts: CoachOptions): CoachAdvice {
  const t0 = performance.now();
  const advice = coachAdviceFrom(cw, opts, [coachSearch(cw, opts)]);
  return { ...advice, ms: performance.now() - t0 };
}

/** The advice from one or more searches of the same world (root-parallel: their statistics added up). */
export function coachAdviceFrom(cw: CoachWorld, opts: CoachOptions, results: SearchResult[]): CoachAdvice {
  ensureRegistry();
  const viewer = cw.viewer as PlayerId;
  const world = cw.world;
  const t0 = performance.now();
  const stats = mergeRoot(results);
  const trivial = results.every((r) => r.trivial);
  const move = (a: Action, visits: number, winRate: number | null): CoachMove => {
    const l = describe(world, viewer, a);
    const pay = paymentSourcesOf(world, viewer, a);
    return {
      key: coachKey(a.move, withoutPayment(a.args)),
      move: a.move,
      ...(a.args ? { args: a.args } : {}),
      label: l.label,
      cardId: l.cardId,
      targetId: l.targetId,
      visits,
      winRate,
      ...(pay ? { pay: pay.text, payWith: { eddies: pay.eddies, legendIds: pay.legendIds } } : {}),
    };
  };
  // Copies of the same card are separate commands with the same label: show each move once.
  const moves: CoachMove[] = [];
  const measures: (number[] | undefined)[] = [];
  const chosen: Action[] = [];
  const allowed = opts.only?.length ? new Set(opts.only) : null;
  const asked = rankStats(stats).filter((r) => !allowed || allowed.has(coachKey(r.action.move, withoutPayment(r.action.args))));
  // Gear put on a Legend that never fights (idle-gear.ts) is never a tip while anything else is possible.
  const useful = RAW_EVAL ? asked : asked.filter((r) => !leadsToIdleGear(world, viewer, r.action));
  const ranked = useful.length ? useful : asked;
  for (const r of ranked) {
    const m = move(r.action, r.visits, trivial ? null : r.visits ? r.value / r.visits : null);
    if (moves.some((x) => x.label === m.label)) continue;
    moves.push(m);
    measures.push(r.measures);
    chosen.push(r.action);
    if (moves.length === 3) break;
  }
  // Why: compared with the next option, if both were simulated enough to say something.
  const enough = (i: number) => (moves[i]?.visits ?? 0) >= 20;
  const why = !trivial && enough(0) && enough(1) ? explain(measures[0], measures[1]) : [];

  // The rest of this turn as the search expects it: the player's own consecutive steps of the most
  // visited line, replayed in this world (a step that does not apply here ends the plan).
  const plan: string[] = [];
  // The line of the search that spent the most on the chosen move.
  // (the same move paid the same way: a move's key leaves its payment out, its args keep it)
  const bestKey = moves[0] ? coachKey(moves[0].move, moves[0].args) : undefined;
  const lineOf = (r: SearchResult) => (r.line?.length && bestKey && coachKey(r.line[0]!.action.move, r.line[0]!.action.args) === bestKey ? r.line[0]!.visits : -1);
  const line = [...results].sort((a, b) => lineOf(b) - lineOf(a))[0]?.line ?? [];
  const rng = new SeededRNG(`${opts.seed}:plan`);
  const rand = () => rng.next();
  if (line.length && moves[0] && coachKey(line[0]!.action.move, line[0]!.action.args) === bestKey) {
    let s = applyAction(world, viewer, line[0]!.action);
    for (let i = 1; s && i < line.length && plan.length < 6; i++) {
      const step = line[i]!;
      s = settle(s, rand);
      const turn = actorOf(s);
      if (!turn || turn.pid !== viewer || step.actor !== cw.viewer) break;
      // A step that would only put a Gear on a Legend that never fights ends the plan (never shown).
      if (!RAW_EVAL && leadsToIdleGear(s, viewer, step.action)) break;
      plan.push(describe(s, viewer, step.action).label);
      if (step.action.move === "passPhase" && s.G.gamePhase === "main" && !s.G.attackState) break;
      s = applyAction(s, viewer, step.action);
    }
  }
  // Which Legends to pay with: searched on its own once the move is chosen. As options of the main search the
  // payment variants thinned it out (the bot with them won 28/64 = 43.8% against the same bot without them).
  let iterations = results.reduce((n, r) => n + r.iterations, 0);
  const best = chosen[0];
  const variants = !RAW_EVAL && !trivial && best ? paymentVariants(world, viewer, best) : [];
  if (best && variants.length) {
    const r = ismctsSearch(world, viewer, { iterations: Math.max(300, Math.min(opts.iterations, 4000)), timeMs: Math.min(2000, Math.max(300, opts.timeMs / 4)), rootActions: [best, ...variants] }, `${opts.seed}:pay`, cw.remembered);
    iterations += r.iterations;
    const rate = (st: RootStat) => (st.visits ? st.value / st.visits : 0);
    // The engine's own payment unless another one does better.
    const auto = r.stats.find((st) => st.action === best);
    const top = r.stats.reduce((a, b) => (rate(b) > rate(a) ? b : a), auto ?? r.stats[0]!);
    if (top.action !== best) moves[0] = { ...move(top.action, moves[0]!.visits, moves[0]!.winRate), key: moves[0]!.key };
  }
  return { stateID: cw.stateID, moves, plan, why, whyVs: why.length ? moves[1]!.label : null, iterations, ms: performance.now() - t0 };
}
