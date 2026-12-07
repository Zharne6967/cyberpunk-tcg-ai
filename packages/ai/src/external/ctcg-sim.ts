/**
 * cyberpunk-tcg-sim.online → our engine (browser extension coach).
 *
 * The site keeps the current game in `window.__cyberpunkTcgApp.snapshot` (per-viewer: the rival's hand
 * and every face-down card are hidden, both deck lists are in the room). We rebuild a complete engine
 * state from it: a real game is set up with both deck lists, then zones, Gig dice and turn flags are
 * overwritten from the snapshot. Cards the viewer cannot see get arbitrary copies from the rest of that
 * player's list — the coach's search re-deals all of them from the viewer's information set anyway.
 */
import { LocalEngine, computeEffectiveCost, createMatchState, createPlayerId, getEffectivePowerFromCatalog, getEffectiveRules, recomputeActiveEffects, type MatchState, type PlayerId } from "@tcg/cyberpunk-engine";
import { getCatalog, toEngineDeckList, type Deck } from "@cpai/core";
import { coachKey } from "@cpai/core/protocol";
import { decideBotCommand, ensureRegistry } from "../decide.ts";
import { actorOf, applyAction, legalActions, type Action } from "../ismcts/actions.ts";

export * from "./ctcg-sim-rules.ts";
import { simDecision, type SimCard, type SimPending, type SimPlayer, type SimSnapshot } from "./ctcg-sim-rules.ts";
import { fitToSeen, guessDeckFromMeta, type SeenCards, type SimMeta } from "./sim-meta.ts";
import bundledMeta from "../../../../data/meta/sim-meta.json" with { type: "json" };

// ---- conversion

export type SimConversion =
  /**
   * only: the coach ranks just these moves (coachKey) — the site asks which of them, e.g. the attack's target.
   * notes: where a deck list came from when the site did not show it (your pasted list, a meta list).
   */
  | { ok: true; state: MatchState; viewer: PlayerId; simIdOf: Map<string, string>; only?: string[]; notes?: string[] }
  | { ok: false; reason: string };

/**
 * Deck lists for games where the site does not show them: the list you pasted into the extension, and
 * what people play (the site's meta reports) for a rival whose list is hidden.
 */
export interface DeckSources {
  mine?: Deck | null;
  meta?: SimMeta | null;
}

/** Every card of this player the snapshot shows (field, Gear, trash, face-up Eddies, hand, Legends). */
export function seenOf(p: SimPlayer | undefined, legendIds: string[] = []): SeenCards {
  const legends = new Set<string>();
  const cards: Record<string, number> = {};
  for (const id of legendIds) {
    const slug = simSlug(id);
    if (slug) legends.add(slug);
  }
  const add = (c: SimCard | string | undefined) => {
    if (!c || typeof c === "string" || !c.cardId || c.faceDown) return;
    const slug = simSlug(c.cardId);
    if (!slug) return;
    if (catalog().bySlug(slug)?.type === "legend") legends.add(slug);
    else cards[slug] = (cards[slug] ?? 0) + 1;
  };
  for (const c of p?.field ?? []) add(c);
  // Gear lies under Units and under face-up Legends (e.g. Arasaka Emergency Radioport on River Ward).
  for (const c of [...(p?.field ?? []), ...(p?.legends ?? [])]) for (const a of c.attachments ?? []) add(a);
  for (const zone of [p?.legends, p?.trash, p?.eddies, p?.hand]) for (const c of zone ?? []) add(c);
  return { legends: [...legends], cards };
}

const short = (d: Deck) =>
  d.legends
    .map((l) => catalog().bySlug(l)?.name ?? l)
    .join(" / ");

/** Both deck lists: from the site when it shows them, otherwise from your pasted list or the meta reports. */
function decksFor(snap: SimSnapshot, me: string, rival: string, sources: DeckSources): { d1: Deck; d2: Deck; notes: string[] } | null {
  const sel = snap.room?.deckSelections ?? {};
  const meta = sources.meta?.decks?.length ? sources.meta : (bundledMeta as unknown as SimMeta);
  const notes: string[] = [];
  const seenMe = seenOf(snap.players?.[me], sel[me]?.deckLegendIds ?? []);
  let d1 = deckFrom(sel[me], "you");
  if (!d1 && sources.mine?.legends?.length === 3) {
    d1 = fitToSeen({ ...sources.mine, id: "you" }, seenMe);
    notes.push("Your list: the one you pasted in the extension");
  }
  if (!d1) {
    const g = guessDeckFromMeta(seenMe, meta, "you");
    if (g) {
      d1 = g.deck;
      notes.push(`Your list is hidden: playing as ${short(g.deck)} from the meta (paste yours in the extension)`);
    }
  }
  let d2 = deckFrom(sel[rival], "rival");
  if (!d2) {
    const g = guessDeckFromMeta(seenOf(snap.players?.[rival], sel[rival]?.deckLegendIds ?? []), meta, "rival");
    if (g) {
      d2 = g.deck;
      const share = g.from.share ? `, ${g.from.share}% of decks` : "";
      notes.push(`Rival's list is hidden: the likeliest meta list, ${short(g.deck)}${share}`);
    }
  }
  return d1 && d2 ? { d1, d2, notes } : null;
}

const catalog = () => getCatalog();

/** The site's card id (`dexter_deshawn_one_last_chance`) → our slug. */
export function simSlug(id: string): string | undefined {
  const c = catalog();
  const direct = c.bySlug(id.replace(/_/g, "-"));
  if (direct) return direct.slug;
  const compact = id.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return c.cards.find((x) => x.slug.replace(/[^a-z0-9]/g, "") === compact)?.slug;
}

function deckFrom(sel: { deckLegendIds?: string[]; deckCardQuantities?: Record<string, number> } | undefined, id: string): Deck | null {
  if (!sel?.deckLegendIds?.length || !sel.deckCardQuantities) return null;
  const legends = sel.deckLegendIds.map(simSlug);
  if (legends.some((l) => !l)) return null;
  const main: Record<string, number> = {};
  for (const [k, n] of Object.entries(sel.deckCardQuantities)) {
    const slug = simSlug(k);
    if (!slug) return null;
    main[slug] = (main[slug] ?? 0) + n;
  }
  return { id, name: id, legends: legends as string[], main };
}

/** A fresh game with both lists, stopped at the first-player choice — made by p1 (you): the engine picks the chooser from the seed. */
function freshState(d1: Deck, d2: Deck, seed: string): LocalEngine {
  let engine: LocalEngine | null = null;
  for (let k = 0; k < 32; k++) {
    engine = new LocalEngine(
      createMatchState({
        players: [
          { id: createPlayerId("p1"), name: "p1" },
          { id: createPlayerId("p2"), name: "p2" },
        ],
        catalog: catalog().engineCatalog,
        deckLists: [toEngineDeckList(d1, "p1"), toEngineDeckList(d2, "p2")],
        seed: k ? `${seed}-${k}` : seed,
      }),
    );
    if ((actorOf(engine.getState())?.pid as string | undefined) === "p1") break;
  }
  return engine!;
}

const run = (engine: LocalEngine, pid: string, a: Action, n: number) =>
  engine.processCommand({ commandID: `conv-${n}`, move: a.move as never, input: a.args ? { args: a.args } : undefined }, pid as PlayerId).success;

/**
 * The opening-hand decision: first player as on the site, the rival's decision made if it came first,
 * your hand exactly as the site shows it (the rest of your list is the deck, in any order).
 */
function setupState(snap: SimSnapshot, d1: Deck, d2: Deck, me: string, rival: string, seed: string): SimConversion {
  const engine = freshState(d1, d2, seed);
  const viewer = createPlayerId("p1");
  const goFirst = snap.game?.firstPlayerId === me;
  const order = legalActions(engine.getState(), viewer).find((a) => a.move === "resolveFirstPlayer" && (a.args as { goFirst?: boolean } | undefined)?.goFirst === goFirst);
  if (!order || !run(engine, "p1", order, 0)) return { ok: false, reason: "Could not set up the game" };
  // The rival went first and has decided: keep (their hand is hidden either way).
  if (!goFirst) {
    const keep = legalActions(engine.getState(), createPlayerId("p2")).find((a) => a.move === "keepHand");
    if (!keep || !run(engine, "p2", keep, 1)) return { ok: false, reason: "Could not set up the game" };
  }
  const st = structuredClone(engine.getState());
  const ps = st.G.players.p1!;
  const mine = [...ps.zones.hand, ...ps.zones.deck] as string[];
  const hand: string[] = [];
  const simIdOf = new Map<string, string>();
  for (const c of snap.players?.[me]?.hand ?? []) {
    const slug = c.cardId ? simSlug(c.cardId) : undefined;
    const def = slug ? catalog().bySlug(slug) : undefined;
    const id = def ? mine.find((x) => !hand.includes(x) && st.G.cardIndex[x]!.definitionId === def.id) : undefined;
    if (!id) return { ok: false, reason: "Unknown card in your hand" };
    hand.push(id);
    if (c.id) simIdOf.set(id, c.id);
  }
  const deck = mine.filter((x) => !hand.includes(x));
  for (const id of hand) st.G.cardIndex[id]!.zone = "hand" as never;
  for (const id of deck) st.G.cardIndex[id]!.zone = "deck" as never;
  ps.zones.hand = hand as never;
  ps.zones.deck = deck as never;
  const turn = actorOf(st);
  if (!turn || (turn.pid as string) !== "p1") return { ok: false, reason: "Rival decides on the opening hand" };
  void rival;
  return { ok: true, state: st, viewer, simIdOf };
}

/**
 * A rival attack you answer (React Step): the rival's Main Phase is rebuilt with the attacker still ready,
 * the same attack is declared in our engine, and the rival's own steps run until it is your response.
 */
function defenseState(snap: SimSnapshot, pending: SimPending, rivalSim: string, seed: string, sources: DeckSources): SimConversion | null {
  const ctx = pending.attackContext!;
  const rewound = structuredClone(snap);
  const attacker = rewound.players?.[rivalSim]?.field?.find((c) => c.id === ctx.attackerId);
  if (!attacker) return null;
  attacker.exhausted = false;
  if (attacker.effects) attacker.effects = attacker.effects.filter((e) => e !== "spent");
  // Before its attack it could attack (the site now says it cannot: it already does).
  if (attacker.canDeclareAttackThisTurn === false) attacker.canDeclareAttackThisTurn = true;
  rewound.controls = { pending: null, primaryActions: [] };
  const conv = convertSimSnapshot(rewound, seed, [], rivalSim, sources);
  if (!conv.ok) return null;
  const engineOf = (sim: string | null | undefined) => (sim ? [...conv.simIdOf].find(([, x]) => x === sim)?.[0] : undefined);
  const attackerId = engineOf(ctx.attackerId);
  if (!attackerId) return null;
  const rivalPid = createPlayerId("p2");
  const targetId = engineOf(ctx.targetId);
  const declare = legalActions(conv.state, rivalPid).find((a) =>
    ctx.targetType === "player" || !targetId ? a.move === "attackRival" && mentions(a, attackerId) : a.move === "attackUnit" && mentions(a, attackerId) && mentions(a, targetId),
  );
  if (!declare) return null;
  let next = applyAction(conv.state, rivalPid, declare);
  for (let step = 0; next && step < 8; step++) {
    const turn = actorOf(next);
    if (!turn) return null;
    // Your response to this attack (not a later step: with no response of yours our engine goes on by itself).
    if (turn.pid === conv.viewer) return next.G.attackState && legalActions(next, conv.viewer).length > 1 ? { ok: true, state: next, viewer: conv.viewer, simIdOf: conv.simIdOf, ...(conv.notes ? { notes: conv.notes } : {}) } : null;
    if (!next.G.attackState) return null;
    // The rival's own steps of the attack (its {Attack} effects): the first option (the site already went past them).
    const options = legalActions(next, turn.pid);
    if (!options.length) return null;
    next = applyAction(next, turn.pid, options[0]!);
  }
  return null;
}

/** Rival moves that would change the attack (a Blocker, a Quick card): never assumed. */
const PLAYS = new Set(["useBlocker", "playCard", "activateAbility", "callLegend", "sellCard", "goSolo"]);

/** Does this action name the engine card (in any argument)? */
const mentions = (a: Action, id: string) => JSON.stringify(a.args ?? {}).includes(`"${id}"`);

/**
 * A choice from a card effect: the site does not say how it was reached, so the move is replayed from
 * the last decision before it — the same card, played or used in our engine, must open a choice of
 * yours. Earlier snapshots are tried too (the site may send a few updates in between).
 */
/**
 * An earlier position with what the table shows now: a Legend face-up now was this one when it was face-down
 * then (a Call reveals it), and cards of yours that came out of your deck since (drawn, trashed by an effect
 * such as V: Streetkid's "Trash 3") are put on top of the deck, so the replayed move meets the same cards.
 */
export function withLaterKnowledge(prev: SimSnapshot, now: SimSnapshot): SimSnapshot {
  const me = now.self?.playerId;
  if (!me) return prev;
  const known = new Map<string, SimCard>();
  const all = (p: SimPlayer | undefined) => [...(p?.hand ?? []), ...(p?.field ?? []), ...[...(p?.field ?? []), ...(p?.legends ?? [])].flatMap((c) => (c.attachments ?? []).filter((a): a is SimCard => typeof a === "object")), ...(p?.legends ?? []), ...(p?.trash ?? []), ...(p?.eddies ?? [])];
  for (const p of Object.values(now.players ?? {})) for (const c of all(p)) if (c.id && c.cardId) known.set(c.id, c);
  const out = structuredClone(prev);
  const before = new Set<string>();
  for (const [pid, p] of Object.entries(out.players ?? {})) {
    for (const c of all(p)) {
      if (!c.id) continue;
      before.add(c.id);
      const k = known.get(c.id);
      if (!c.cardId && k?.cardId && pid === me) c.cardId = k.cardId;
    }
  }
  const mine = now.players?.[me];
  const fromDeck = all(mine)
    .filter((c) => c.id && c.cardId && !before.has(c.id) && c.zone !== "eddie")
    .map((c) => c.cardId!);
  if (fromDeck.length && out.players?.[me]) out.players[me]!.deckTop = fromDeck;
  return out;
}

function choiceState(now: SimSnapshot, pending: SimPending, previous: SimSnapshot[], seed: string, sources: DeckSources): SimConversion | null {
  const replayed = replayChoice(now, pending, previous, seed, sources);
  if (replayed && (replayed.score >= 1 || replayed.final)) return replayed.conv;
  // A step of your attack the replay did not reach (several "when spent" effects, e.g. Arasaka Emergency
  // Radioport and Zetatech Faceplate on the attacker, then the Gig to steal): rebuilt from the table as it is now.
  const myTurn = !now.game?.activePlayerId || now.game.activePlayerId === now.self?.playerId;
  const inAttack = myTurn && (now.game?.turnStep === "attack" || /steal|trigger/i.test(pending.type ?? "") || !!pending.attackContext);
  const rebuilt = inAttack ? attackChoiceNow(now, pending, seed, sources) : null;
  if (rebuilt && (!replayed || rebuilt.score > replayed.score)) return rebuilt.conv;
  return replayed?.conv ?? null;
}

/**
 * The choice replayed from your last Main Phase positions (`previous`): the move that led here is played again
 * in our engine until a choice like the site's opens. `score`: how well its options match the site's labels
 * (1: all of them); `final`: the site's own split of one move (attack target, Gear host), ranked as such.
 */
function replayChoice(now: SimSnapshot, pending: SimPending, previous: SimSnapshot[], seed: string, sources: DeckSources): { conv: SimConversion; score: number; final?: boolean } | null {
  const source = pending.sourceCard?.id;
  if (!source) return null;
  // The site splits one of our moves in two (attack → its target, Gear → its host): rank those moves.
  const splitMove = /attack_target|equip|attach|host/i.test(pending.type ?? "");
  let fallback: SimConversion | null = null;
  let best: { conv: SimConversion; score: number } | null = null;
  const me0 = now.self?.playerId;
  const hand = (me0 ? (now.players?.[me0]?.hand ?? []) : []).map((c) => (c.cardId ? simSlug(c.cardId) : undefined)).filter((x): x is string => !!x);
  const gigs = siteGigs(now);
  for (const earlier of previous) {
    const prev = withLaterKnowledge(earlier, now);
    // The rival's Main Phase (your choice comes from the rival's move, e.g. Live with the Aftermath: "Each player
    // defeats one of their Units"): rebuilt with the rival to act, and the rival's moves are replayed.
    const me = prev.self?.playerId;
    const rivalSim = prev.game?.activePlayerId && prev.game.activePlayerId !== me && simDecision(prev).kind === "wait" ? prev.game.activePlayerId : undefined;
    let playedSim: string[] = [];
    if (rivalSim) {
      // The rival's cards played since (hidden in its hand before): the card the choice comes from, and any card
      // of the rival's the table shows now but not then (e.g. the Program that adjusted your Gig and so set off
      // your Meredith Stout) — put into its hand.
      const rp = prev.players?.[rivalSim];
      const zonesOf = (p: SimPlayer | undefined) => [...(p?.hand ?? []), ...(p?.field ?? []), ...(p?.field ?? []).flatMap((c) => (c.attachments ?? []).filter((a): a is SimCard => typeof a === "object")), ...(p?.legends ?? []), ...(p?.trash ?? [])];
      const had = new Set(zonesOf(rp).map((c) => c.id));
      const np = now.players?.[rivalSim];
      const played = [...(pending.sourceCard?.cardId && !had.has(source) ? [{ id: source, cardId: pending.sourceCard.cardId }] : []), ...zonesOf(np).filter((c) => c.id && c.cardId && !had.has(c.id) && c.id !== source && np?.hand?.every((h) => h.id !== c.id))];
      playedSim = played.map((c) => c.id!);
      if (rp?.hand && played.length) {
        const hand = [...rp.hand];
        for (const c of played) {
          const i = hand.findIndex((h) => !h.cardId);
          if (i < 0) break;
          hand[i] = { id: c.id!, cardId: c.cardId!, zone: "hand" };
        }
        rp.hand = hand;
      }
    }
    const conv = convertSimSnapshot(rivalSim ? { ...prev, controls: { pending: null, primaryActions: [] } } : prev, seed, [], rivalSim, sources);
    if (!conv.ok) continue;
    const engineId = [...conv.simIdOf].find(([, sim]) => sim === source)?.[0];
    if (!engineId) continue;
    const actor = rivalSim ? createPlayerId("p2") : conv.viewer;
    if (rivalSim) {
      const all = legalActions(conv.state, actor);
      // Its moves with the card the choice comes from, or with a card it played since, first.
      const playedEngine = [...conv.simIdOf].filter(([, sim]) => playedSim.includes(sim)).map(([id]) => id);
      const named = all.filter((x) => mentions(x, engineId) || playedEngine.some((id) => mentions(x, id)));
      const others = all.filter((x) => !named.includes(x) && x.move !== "passPhase");
      const byName = reachChoice(conv.state, conv.viewer, named, engineId, pending, { actor, hand, gigs });
      const byOther = byName && byName.score >= 1 ? null : reachChoice(conv.state, conv.viewer, others, engineId, pending, { actor, hand, gigs });
      const found = byOther && (!byName || byOther.score > byName.score) ? byOther : byName;
      if (found) {
        syncGigs(found.state, now, conv.viewer as string);
        const c: SimConversion = { ok: true, state: found.state, viewer: conv.viewer, simIdOf: conv.simIdOf, ...(conv.notes ? { notes: conv.notes } : {}) };
        if (found.score >= 1) return { conv: c, score: found.score };
        if (!best || found.score > best.score) best = { conv: c, score: found.score };
      }
      continue;
    }
    // Only the moves this choice belongs to: the target of your declared attack is one of that attacker's
    // attacks (not a Gear for it, which the hand may also hold); the host of a Gear is one of that Gear's plays.
    const all = legalActions(conv.state, conv.viewer);
    const attacker = /attack/i.test(pending.type ?? "") || (pending.attackContext && !pending.attackContext.targetId);
    const arg = (x: Action, k: string) => (x.args as Record<string, unknown> | undefined)?.[k];
    const candidates = attacker
      ? all.filter((x) => (x.move === "attackRival" || x.move === "attackUnit") && arg(x, "attackerId") === engineId)
      : /equip|attach|host/i.test(pending.type ?? "")
        ? all.filter((x) => x.move === "playCard" && arg(x, "cardId") === engineId)
        : all.filter((x) => mentions(x, engineId));
    const asRoot = candidates.length > 1 ? { ...conv, only: candidates.map((a) => coachKey(a.move, a.args)) } : null;
    if (splitMove && asRoot) return { conv: asRoot, score: 1, final: true };
    // One target only (e.g. RIVAL GIGS when no rival Unit can be attacked): still this step, not a later one.
    if (splitMove && candidates.length === 1) return { conv: { ...conv, only: candidates.map((a) => coachKey(a.move, a.args)) }, score: 1, final: true };
    fallback ??= asRoot;
    // The moves that may have led here: those naming the card first, then any other (a trigger such as
    // Arasaka Emergency Radioport's "when this Legend is spent" opens a choice from a card the move does not name).
    // Passing the turn last: "at the end of your turn" effects (MaxTac Squadron: ready a friendly face-up Legend).
    // A Gear's moves are its host's (Dying Night: V's Pistol: "{Attack} Decrease a Gig by up to 2"): tried before
    // the rest, which may use up the search before the host's attack.
    const host = (conv.state.G.cardIndex[engineId]?.meta as { attachedToId?: string | null } | undefined)?.attachedToId;
    const byHost = host ? all.filter((x) => !candidates.includes(x) && mentions(x, host)) : [];
    // In an attack (the site's turn step), your attacks next: a Blocker's effect (Augmented Negotiators: "When this
    // Unit uses {Blocker}, a Rival discards 1") opens after your attack, and playing cards first uses up the search.
    const attacking = now.game?.turnStep === "attack" || !!pending.attackContext;
    const attacks = attacking ? all.filter((x) => !candidates.includes(x) && !byHost.includes(x) && (x.move === "attackRival" || x.move === "attackUnit")) : [];
    const rest = [...all.filter((x) => !candidates.includes(x) && !byHost.includes(x) && !attacks.includes(x) && x.move !== "passPhase"), ...all.filter((x) => !candidates.includes(x) && x.move === "passPhase")];
    // Each group only while no move of an earlier one reached the choice exactly (Evelyn Parker's "discard" opens
    // from her own play and from Les Elemens': your hand as the site shows it tells which).
    let found: { state: MatchState; score: number } | null = null;
    for (const group of [candidates, byHost, attacks, rest]) {
      if (found && found.score >= 1) break;
      const r = group.length ? reachChoice(conv.state, conv.viewer, group, engineId, pending, { hand, gigs }) : null;
      if (r && (!found || r.score > found.score)) found = r;
    }
    if (found) {
      syncGigs(found.state, now, conv.viewer as string);
      const c: SimConversion = { ok: true, state: found.state, viewer: conv.viewer, simIdOf: conv.simIdOf, ...(conv.notes ? { notes: conv.notes } : {}) };
      if (found.score >= 1) return { conv: c, score: found.score };
      if (!best || found.score > best.score) best = { conv: c, score: found.score };
    }
  }
  return best ?? (fallback ? { conv: fallback, score: 0 } : null);
}

/**
 * A choice in the middle of your attack, rebuilt from the table as the site shows it now: the attacker (spent
 * now) ready again and its attack declared in our engine; the steps the site already went through are answered
 * without changing anything (Decline, Choose none, No adjustment — the table already shows what they did), up
 * to the choice the site shows. When the site does not name the attacker, each of your spent Units is tried.
 */
function attackChoiceNow(now: SimSnapshot, pending: SimPending, seed: string, sources: DeckSources): { conv: SimConversion; score: number } | null {
  const me = now.self?.playerId;
  const field = me ? (now.players?.[me]?.field ?? []) : [];
  const source = pending.sourceCard?.id;
  const attackers = field.filter((c) => c.id && (source ? c.id === source : c.exhausted));
  let best: { conv: SimConversion; score: number } | null = null;
  for (const att of attackers.slice(0, 4)) {
    const rewound = structuredClone(now);
    const unit = rewound.players![me!]!.field!.find((c) => c.id === att.id)!;
    unit.exhausted = false;
    if (unit.effects) unit.effects = unit.effects.filter((e) => e !== "spent");
    if (unit.canDeclareAttackThisTurn === false) unit.canDeclareAttackThisTurn = true;
    rewound.controls = { pending: null, primaryActions: ["end_turn"] };
    rewound.game = { ...rewound.game, turnStep: "play" };
    const conv = convertSimSnapshot(rewound, seed, [], undefined, sources);
    if (!conv.ok) continue;
    const engineId = [...conv.simIdOf].find(([, sim]) => sim === att.id)?.[0];
    if (!engineId) continue;
    const attacks = legalActions(conv.state, conv.viewer).filter((x) => (x.move === "attackRival" || x.move === "attackUnit") && (x.args as Record<string, unknown> | undefined)?.attackerId === engineId);
    const found = reachChoice(conv.state, conv.viewer, attacks, engineId, pending, { maxDepth: 6, quietFirst: true });
    if (!found || (best && found.score <= best.score)) continue;
    syncGigs(found.state, now, conv.viewer as string);
    best = { conv: { ok: true, state: found.state, viewer: conv.viewer, simIdOf: conv.simIdOf, ...(conv.notes ? { notes: conv.notes } : {}) }, score: found.score };
    if (found.score >= 1) break;
  }
  return best;
}

/** A choice's option that changes nothing (the site already did that step): Decline, Choose none, No adjustment. */
function quiet(a: Action): boolean {
  const g = (a.args ?? {}) as Record<string, unknown>;
  return g.pass === true || g.kind === "noAdjustment" || (Array.isArray(g.targetIds) && g.targetIds.length === 0);
}

/**
 * The Gigs as the site shows them now, on a replayed position (an earlier step of the same move may have
 * changed them): each player's Gigs get the site's values, die type by die type; a die the replay left with
 * the other player is moved over.
 */
function syncGigs(s: MatchState, now: SimSnapshot, viewer: string): void {
  const me = now.self?.playerId;
  const pidOf = (sim: string) => (sim === me ? viewer : (Object.keys(s.G.players).find((p) => p !== viewer) ?? viewer));
  for (const [sim, sp] of Object.entries(now.players ?? {})) {
    const pid = pidOf(sim);
    const used = new Set<string>();
    for (const d of sp.gigDice ?? []) {
      const type = (d.label ?? `d${d.sides ?? 0}`).toLowerCase();
      const mine = s.G.players[pid]!.gigArea as string[];
      let id = mine.find((x) => !used.has(x) && String(s.G.gigDice[x]!.dieType).toLowerCase() === type && s.G.gigDice[x]!.faceValue === d.value) ?? mine.find((x) => !used.has(x) && String(s.G.gigDice[x]!.dieType).toLowerCase() === type);
      if (!id) {
        // The replay has this die elsewhere (with the other player, or not rolled): bring it here.
        const other = Object.values(s.G.gigDice).find((g) => !used.has(g.id as string) && String(g.dieType).toLowerCase() === type && !mine.includes(g.id as string) && (g.location === "gigArea" || (g.ownerId as string) === pid));
        if (!other) continue;
        id = other.id as string;
        for (const pl of Object.values(s.G.players)) {
          pl.gigArea = (pl.gigArea as string[]).filter((x) => x !== id) as never;
          pl.fixerArea = (pl.fixerArea as string[]).filter((x) => x !== id) as never;
        }
        // The filter above made new lists: onto this player's new one (the D20 stolen with 6th Street Recruits'
        // D6 was left in no Gig area).
        (s.G.players[pid]!.gigArea as string[]).push(id);
        other.location = "gigArea";
        other.ownerId = pid as never;
      }
      used.add(id);
      s.G.gigDice[id]!.faceValue = d.value ?? s.G.gigDice[id]!.faceValue;
    }
  }
}

/** Card names (and choice option ids) an action refers to, for matching the site's option labels. */
function optionWords(s: MatchState, a: Action): string[] {
  const out: string[] = [];
  const triggers = (s.G.turnMetadata.pendingChoice as { type?: string; payload?: { options?: { triggerId: string; cardName: string }[] } } | undefined)?.payload?.options;
  const values = Object.values((a.args ?? {}) as Record<string, unknown>).flat();
  // A move naming a card or a die is named by it, not by its kind ("adjust" fits every Gig: La Llorona's
  // "increase a Gig by up to 3" on your D6 or on your D12).
  const named = values.some((v) => typeof v === "string" && (!!s.G.cardIndex[v] || !!s.G.gigDice[v]));
  for (const v of values) {
    if (typeof v !== "string") continue;
    const c = s.G.cardIndex[v];
    if (c) {
      out.push(norm(catalog().engineCatalog.get(c.definitionId)?.name ?? ""));
      // A Legend by its place too, as the site names face-down ones ("LOOK AT L2", "CALL L2").
      const slot = c.zone === "legendArea" ? (s.G.players[c.controllerId as string]?.zones.legendArea as string[] | undefined)?.indexOf(v) : -1;
      if (slot !== undefined && slot >= 0) out.push(`L${slot + 1}`);
    } else if (s.G.gigDice[v]) out.push(norm(`${s.G.gigDice[v]!.dieType} ${s.G.gigDice[v]!.faceValue}`), norm(String(s.G.gigDice[v]!.dieType)));
    // Which trigger first: the card it comes from (the site's buttons are those cards).
    else if (triggers?.some((t) => t.triggerId === v)) out.push(norm(triggers.find((t) => t.triggerId === v)!.cardName));
    else if (!named) out.push(norm(v));
  }
  return out.filter(Boolean);
}
const norm = (x: string) => x.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();

/** How many cards your hand in `s` differs by from the hand the site shows (slugs; 0 when not given). */
function handOff(s: MatchState, viewer: PlayerId, want: string[] | undefined): number {
  if (!want) return 0;
  return multisetOff(((s.G.players[viewer as string]?.zones.hand ?? []) as string[]).map((id) => catalog().engineCatalog.get(s.G.cardIndex[id]?.definitionId ?? "")?.slug ?? "?"), want);
}

/** Both players' Gigs as the site shows them ("d8:4"), yours first. */
type SiteGigs = { mine: string[]; theirs: string[] };
function siteGigs(now: SimSnapshot): SiteGigs {
  const me = now.self?.playerId;
  const of = (p: SimPlayer | undefined) => (p?.gigDice ?? []).map((d) => `${(d.label ?? `d${d.sides ?? 0}`).toLowerCase()}:${d.value}`);
  const rival = Object.keys(now.players ?? {}).find((p) => p !== me);
  return { mine: of(me ? now.players?.[me] : undefined), theirs: of(rival ? now.players?.[rival] : undefined) };
}

/** How many Gigs in `s` differ from the site's (type and value, per player; 0 when not given). */
function gigOff(s: MatchState, viewer: PlayerId, want: SiteGigs | undefined): number {
  if (!want) return 0;
  const rival = Object.keys(s.G.players).find((p) => p !== viewer);
  const of = (pid: string | undefined) => (pid ? ((s.G.players[pid]?.gigArea ?? []) as string[]) : []).map((id) => `${String(s.G.gigDice[id]?.dieType).toLowerCase()}:${s.G.gigDice[id]?.faceValue}`);
  return multisetOff(of(viewer as string), want.mine) + multisetOff(of(rival), want.theirs);
}

function multisetOff(have: string[], want: string[]): number {
  const left = new Map<string, number>();
  for (const h of have) left.set(h, (left.get(h) ?? 0) + 1);
  let off = 0;
  for (const w of want) {
    const n = left.get(w) ?? 0;
    if (n) left.set(w, n - 1);
    else off++;
  }
  for (const n of left.values()) off += n;
  return off;
}

/**
 * Replay each move (and, for an effect in several steps, each answer to its earlier steps) until a choice of
 * yours from the site's source card opens; when the site lists its options, the step whose options match
 * them best is taken (e.g. River Ward: "which Gear" first, then "which host" — the site may show the second).
 */
function reachChoice(
  start: MatchState,
  viewer: PlayerId,
  moves: Action[],
  sourceId: string,
  pending: SimPending,
  /**
   * maxDepth: how many of your earlier steps to answer; quietFirst: answers that change nothing first, and stop at
   * a full match; actor: who plays `moves` (the rival, when your choice comes from the rival's move); hand: your
   * hand as the site shows it (card slugs), a step with another hand ranks lower; gigs: the Gigs as the site
   * shows them, answers that leave the table like that are tried first.
   */
  how: { maxDepth?: number; quietFirst?: boolean; actor?: PlayerId; hand?: string[]; gigs?: SiteGigs } = {},
): { state: MatchState; score: number } | null {
  const labels = (pending.options ?? []).map(norm).filter(Boolean);
  const maxDepth = how.maxDepth ?? 3;
  let best: { state: MatchState; score: number; depth: number } | null = null;
  let budget = 600;
  // Answers tried past maxDepth (one line each, no branching): a long chain of "when spent" steps. Per move, so
  // that the moves tried first do not use it up.
  let deep = 0;
  const done = () => how.quietFirst && !!best && (best as { score: number }).score >= 1;
  const consider = (s: MatchState, depth: number) => {
    const options = legalActions(s, viewer);
    if (options.length < 2) return;
    // How many of the site's labels this choice's options name (all of them when the site gives none).
    const words = options.map((o) => optionWords(s, o));
    // A label matched by a whole word (a card's name, "D8 5") counts fully, by a part of it ("D8") half.
    // A die type alone ("D12") is half a match for a die with its value ("D12 7"): Hanako's first step lists
    // your D12 (11), the step the site shows lists the rival's D12 (7).
    const one = (w: string, l: string) => (!w ? 0 : w === l ? 1 : l.includes(w) ? (w.length >= l.length * 0.6 && !/^D\d+$/.test(w) ? 1 : 0.5) : w.includes(l) ? 0.8 : 0);
    const match = (l: string) => Math.max(0, ...words.flatMap((ws) => ws.map((w) => one(w, l))));
    // An option the site does not list costs a little (MaxTac Squadron ×2: the first one readied Dexter DeShawn,
    // so the second lists Jackie Welles and Padre only).
    const extra = labels.length ? words.filter((ws) => ws.length && Math.max(0, ...labels.flatMap((l) => ws.map((w) => one(w, l)))) < 0.5).length / options.length : 0;
    const full = (labels.length ? labels.reduce((sum, l) => sum + match(l), 0) / labels.length : 1) - 0.04 * extra - 0.03 * Math.min(3, handOff(s, viewer, how.hand)) - 0.03 * Math.min(3, gigOff(s, viewer, how.gigs));
    // A step of another card than the one the site names (e.g. a "when spent" adjust before 6th Street Recruits'
    // "increase a Gig by up to 6") is never a full match, and ranks below that card's step with options alike
    // (Zetatech Faceplate's "adjust a Gig by up to 1" and Dying Night: V's Pistol's "{Attack} Decrease a Gig by
    // up to 2" in one attack: both list every Gig).
    const from = (s.G.turnMetadata.pendingChoice as { payload?: { sourceCardId?: string } } | undefined)?.payload?.sourceCardId;
    const score = from && from !== sourceId ? Math.min(full, 0.95) * 0.85 : full;
    if (!best || score > best.score || (score === best.score && depth < best.depth)) best = { state: s, score, depth };
  };
  // How far a position is from the table the site shows (your hand, both players' Gigs).
  const off = (s: MatchState) => gigOff(s, viewer, how.gigs) + handOff(s, viewer, how.hand);
  // Answers played (the first `limit`), those closest to the site's table first when it shows one (then all of
  // up to 64 are tried; stable: in the given order otherwise).
  const fitFirst = (s: MatchState, pid: PlayerId, options: Action[], limit: number) =>
    options
      .slice(0, how.gigs || how.hand ? 64 : limit)
      .map((action) => ({ action, next: applyAction(s, pid, action) }))
      .filter((n): n is { action: Action; next: MatchState } => !!n.next)
      .map((n) => ({ ...n, off: off(n.next) }))
      .sort((a, b) => a.off - b.off);
  const follow = (s: MatchState | null, depth: number) => {
    if (--budget < 0 || done()) return;
    // Your forced steps, and the rival letting an attack through (the site shows your choice, so the
    // attack went on — e.g. which Gig to steal).
    for (let step = 0; s && step < 12; step++) {
      const turn = actorOf(s);
      if (!turn) return;
      const options = legalActions(s, turn.pid);
      if (turn.pid === viewer) {
        const pc = s.G.turnMetadata.pendingChoice as { payload?: { sourceCardId?: string } } | undefined;
        if (pc && options.length > 1) {
          const same = pc.payload?.sourceCardId === sourceId;
          if (same || s.G.attackState) consider(s, depth);
          // A later step (of the same effect, or after another card's choice — e.g. which trigger first):
          // answer this one each way, a few levels deep.
          const order = how.quietFirst ? [...options.filter(quiet), ...options.filter((o) => !quiet(o))] : options;
          // The card's own earlier step each way (La Llorona: which of 8 Gigs), another card's a few — those
          // leaving the Gigs as the site shows them first.
          if (same && best && (best as { score: number }).score === 1) return;
          if (depth < maxDepth) {
            for (const n of fitFirst(s, viewer, order, same ? 16 : 8).slice(0, same ? 16 : 8)) follow(n.next, depth + 1);
            return;
          }
          // Deeper than that: on with the one answer that brings the table closer to the site's (Rogue Amendiares
          // twice — two odd Gigs stolen: you discarded Sandevistan to the first, the site shows the second).
          // Another card's step on the way (Augmented Negotiators blocking after four "when spent" steps of the
          // attacker's Gear): the closest answer even when no closer.
          if ((deep -= options.length) < 0) return;
          const closer = fitFirst(s, viewer, order, 1)[0];
          if (!closer || (same && closer.off >= off(s))) return;
          s = closer.next;
          continue;
        }
        // Your React Step to the rival's attack that opened this choice later (e.g. Rogue Amendiares: its Legend
        // steals a Gig, a Rival discards 1): you let the attack through.
        if (!pc && s.G.attackState && how.actor && how.actor !== viewer && options.length > 1) {
          const through = options.find((o) => o.move === "passPhase") ?? options.find((o) => o.move === "resolveAttack");
          if (!through) return;
          s = applyAction(s, viewer, through);
          continue;
        }
        if (options.length !== 1 || (!s.G.attackState && !pc)) return;
        s = applyAction(s, turn.pid, options[0]!);
      } else {
        // A choice from the rival's card (Augmented Negotiators: "When this Unit uses {Blocker}, a Rival
        // discards 1"): the rival used that card; otherwise the rival let the attack through.
        const pass = options.find((o) => mentions(o, sourceId)) ?? options.find((o) => o.move === "passPhase") ?? options.find((o) => o.move === "resolveAttack") ?? options.find((o) => !PLAYS.has(o.move));
        // The rival's choices — in its move (the site already made them; e.g. which Gig it adjusts decides
        // whether your Meredith Stout triggers) or in yours (Live with the Aftermath: "Each player defeats one of
        // their Units"): the one naming the card, else each of a few.
        if (s.G.turnMetadata.pendingChoice) {
          const named = options.find((o) => mentions(o, sourceId));
          if (named || options.length === 1 || depth >= maxDepth) {
            // Deeper than maxDepth: the answer closest to the site's table.
            if (!named && options.length > 1 && (deep -= options.length) < 0) return;
            s = named || options.length === 1 ? applyAction(s, turn.pid, named ?? options[0]!) : (fitFirst(s, turn.pid, options, 1)[0]?.next ?? null);
            continue;
          }
          // The answers leaving the Gigs as the site shows them first (Padre: Man of the Cross copies one Gig onto
          // another — onto yours sets off your Meredith Stout); then one per thing it picks (each die, each card).
          const what = (o: Action) => { const g = (o.args ?? {}) as Record<string, unknown>; return JSON.stringify(g.dieId ?? g.targetIds ?? g.cardIds ?? g.cardId ?? g); };
          const seen = new Set<string>();
          const picks = fitFirst(s, turn.pid, options, 64).filter((n) => !seen.has(`${what(n.action)}:${n.off}`) && !!seen.add(`${what(n.action)}:${n.off}`));
          for (const n of picks.slice(0, 8)) follow(n.next, depth + 1);
          return;
        }
        if (!pass || !s.G.attackState) return;
        s = applyAction(s, turn.pid, pass);
      }
    }
  };
  for (const a of moves) {
    deep = 600;
    follow(applyAction(start, how.actor ?? viewer, a), 0);
    if (best && (best as { score: number }).score === 1 && (!labels.length || how.quietFirst)) break;
  }
  const b = best as { state: MatchState; score: number } | null;
  return b ? { state: b.state, score: b.score } : null;
}

/** Set a game up with both lists and play the setup with the greedy bot (any finished setup will do). */
function baseState(d1: Deck, d2: Deck, seed: string): MatchState | null {
  const p1 = createPlayerId("p1");
  const p2 = createPlayerId("p2");
  const engine = new LocalEngine(
    createMatchState({
      players: [
        { id: p1, name: "p1" },
        { id: p2, name: "p2" },
      ],
      catalog: catalog().engineCatalog,
      deckLists: [toEngineDeckList(d1, "p1"), toEngineDeckList(d2, "p2")],
      seed,
    }),
  );
  for (let i = 0; i < 60 && engine.getState().G.gamePhase === "setup"; i++) {
    const s = engine.getState();
    const t = actorOf(s);
    if (!t) return null;
    const d = decideBotCommand(s, t.pid, "greedy", `${seed}:setup:${i}`);
    if (!d || !engine.processCommand({ commandID: `setup-${i}`, move: d.move as never, input: d.args ? { args: d.args } : undefined }, t.pid).success) return null;
  }
  return engine.getState().G.gamePhase === "setup" ? null : structuredClone(engine.getState());
}

const defaultMeta = () => ({
  spent: false,
  faceDown: false,
  revealed: false,
  damage: 0,
  powerModifier: 0,
  powerMultiplier: 1,
  counters: {},
  attachedGearIds: [] as string[],
  attachedToId: null as string | null,
  hasLag: false,
  hasAttackedThisTurn: false,
  hasStolenGigThisTurn: false,
});

/**
 * Rebuild the viewer's decision point in our engine. Supported: the viewer's Main Phase (no choice or
 * attack in progress) and the Start Phase Gig roll. Anything else returns a reason instead.
 */
/**
 * Rebuild the viewer's decision point. `previous`: the viewer's last Main/Start Phase positions (a choice
 * is replayed from them). `activeSim` (internal): rebuild the rival's Main Phase instead (React Step).
 */
export function convertSimSnapshot(snap: SimSnapshot, seed = "ctcg-sim", previous: SimSnapshot[] = [], activeSim?: string, sources: DeckSources = {}): SimConversion {
  ensureRegistry();
  const me = snap.self?.playerId ?? undefined;
  const game = snap.game ?? {};
  const players = snap.players ?? {};
  const order = game.playerOrder?.length === 2 ? game.playerOrder : Object.keys(players);
  const rival = order.find((p) => p !== me);
  if (!me || !rival || !players[me] || !players[rival]) return { ok: false, reason: "No game in progress" };
  const decision: ReturnType<typeof simDecision> = activeSim ? { kind: "main" } : simDecision(snap);
  if (decision.kind === "wait") return { ok: false, reason: decision.reason };
  if (decision.kind === "choice") {
    const pending = (typeof snap.controls?.pending === "object" ? snap.controls.pending : null) ?? {};
    const attack = pending.attackContext;
    if (attack?.attackerId && attack.attackerPlayerId && attack.attackerPlayerId !== me) {
      // A card's choice during the rival's attack (La Llorona's "increase a Gig" after its {Blocker}, a called
      // Legend's "choose one effect"): replayed from your React Step; the React Step itself is rebuilt directly.
      if (pending.sourceCard?.id && !/defense/i.test(pending.type ?? "")) {
        const replayed = choiceState(snap, pending, previous, seed, sources);
        if (replayed) return replayed;
      }
      return defenseState(snap, pending, attack.attackerPlayerId, seed, sources) ?? { ok: false, reason: `Your choice: ${decision.label}` };
    }
    // After USE QUICK in the React Step the site asks which Quick card or ability ("PLAY DETONATE", "USE RIVER",
    // "BACK"), without the attack: the React Step before it is rebuilt and only its Quick plays are ranked.
    if (/quick/i.test(pending.type ?? "")) {
      const before = previous.find((p) => {
        const pp = typeof p.controls?.pending === "object" ? p.controls.pending : null;
        return !!pp?.attackContext?.attackerId && pp.attackContext.attackerPlayerId !== me;
      });
      const conv = before ? convertSimSnapshot(withLaterKnowledge(before, snap), seed, [], undefined, sources) : null;
      if (conv?.ok) {
        const quick = legalActions(conv.state, conv.viewer).filter((a) => a.move === "playCard" || a.move === "activateAbility");
        if (quick.length) return { ...conv, only: quick.map((a) => coachKey(a.move, a.args)) };
      }
      return { ok: false, reason: `Your choice: ${decision.label}` };
    }
    return choiceState(snap, pending, previous, seed, sources) ?? { ok: false, reason: `Your choice: ${decision.label}` };
  }

  const lists = decksFor(snap, me, rival, sources);
  if (!lists) return { ok: false, reason: "Deck lists are not visible in this game: paste your deck in the extension" };
  const { d1, d2, notes } = lists;
  const withNotes = (r: SimConversion): SimConversion => (r.ok && notes.length ? { ...r, notes } : r);
  if (decision.kind === "order") return withNotes({ ok: true, state: structuredClone(freshState(d1, d2, seed).getState()), viewer: createPlayerId("p1"), simIdOf: new Map() });
  if (decision.kind === "mulligan") return withNotes(setupState(snap, d1, d2, me, rival, seed));
  const phase = decision.kind;
  const activePid = activeSim && activeSim !== me ? "p2" : "p1";
  const s = baseState(d1, d2, seed);
  if (!s) return { ok: false, reason: "Could not set up the game" };

  const pidOf: Record<string, string> = { [me]: "p1", [rival]: "p2" };
  const simIdOf = new Map<string, string>();
  const engineCat = catalog().engineCatalog;
  const typeOf = (defId: string) => engineCat.get(defId)?.type;

  for (const [simPid, pid] of Object.entries(pidOf)) {
    const sp = players[simPid]!;
    const ps = s.G.players[pid]!;
    // Every card of this player, by definition (legends separately: they only ever sit in the Legend area or the field).
    const pools = new Map<string, string[]>();
    const legendPool: string[] = [];
    for (const card of Object.values(s.G.cardIndex)) {
      if ((card.ownerId as string) !== pid) continue;
      card.meta = defaultMeta() as never;
      card.controllerId = card.ownerId;
      if (typeOf(card.definitionId) === "legend") legendPool.push(card.instanceId as string);
      else {
        const list = pools.get(card.definitionId) ?? [];
        list.push(card.instanceId as string);
        pools.set(card.definitionId, list);
      }
    }
    const takeKnown = (c: SimCard): string | null => {
      const slug = c.cardId ? simSlug(c.cardId) : undefined;
      const def = slug ? catalog().bySlug(slug) : undefined;
      if (!def) return null;
      if (def.type === "legend") {
        const i = legendPool.findIndex((id) => s.G.cardIndex[id]!.definitionId === def.id);
        return i >= 0 ? legendPool.splice(i, 1)[0]! : null;
      }
      return pools.get(def.id)?.pop() ?? null;
    };
    const takeAny = (): string | null => {
      for (const list of pools.values()) if (list.length) return list.pop()!;
      return null;
    };
    const zones: Record<string, string[]> = { legendArea: [], hand: [], deck: [], eddieArea: [], field: [], trash: [], removedFromGame: [] };
    const place = (id: string | null, zone: string, c?: SimCard) => {
      if (!id) return null;
      const card = s.G.cardIndex[id]!;
      card.zone = zone as never;
      zones[zone]!.push(id);
      if (c?.id) simIdOf.set(id, c.id);
      return card;
    };

    // Field (Units, played Legends, Gear attached under them).
    for (const c of sp.field ?? []) {
      const card = place(takeKnown(c), "field", c);
      if (!card) continue;
      card.meta.spent = !!c.exhausted;
      // A Unit of yours that is ready but cannot attack was played this turn (Lag).
      // Lag: the site marks it (status "lag"); older snapshots: a ready Unit of yours that cannot attack.
      if (c.effects) card.meta.hasLag = c.effects.includes("lag");
      else if (pid === activePid && phase === "main" && !c.exhausted && c.canDeclareAttackThisTurn === false && c.type !== "Gear") card.meta.hasLag = true;
      for (const a of c.attachments ?? []) {
        const ac = typeof a === "string" ? { id: a } : a;
        const gear = place(takeKnown(ac), "field", ac);
        if (!gear) continue;
        gear.meta.attachedToId = card.instanceId as never;
        card.meta.attachedGearIds.push(gear.instanceId as never);
      }
    }
    // Legend area in slot order: known (face-up) ones first by identity, face-down ones from what is left.
    const legends = [...(sp.legends ?? [])].sort((a, b) => (a.slotIndex ?? 0) - (b.slotIndex ?? 0));
    const legendIds = legends.map((c) => (c.cardId ? takeKnown(c) : null));
    legends.forEach((c, i) => {
      const id = legendIds[i] ?? legendPool.shift() ?? null;
      const card = place(id, "legendArea", c);
      if (!card) return;
      card.meta.faceDown = !!c.faceDown;
      card.meta.spent = !!c.exhausted;
      // Gear on a face-up Legend (e.g. Arasaka Emergency Radioport on River Ward): in the engine it lies in the
      // field zone, attached to the Legend.
      for (const a of c.attachments ?? []) {
        const ac = typeof a === "string" ? { id: a } : a;
        const gear = place(takeKnown(ac), "field", ac);
        if (!gear) continue;
        gear.meta.attachedToId = card.instanceId as never;
        card.meta.attachedGearIds.push(gear.instanceId as never);
      }
    });
    for (const c of sp.trash ?? []) place(takeKnown(c), "trash", c);
    // Hand: yours by identity; the rival's only as a count.
    const hand = sp.hand ?? [];
    for (const c of hand) place(c.cardId ? takeKnown(c) : takeAny(), "hand", c);
    for (let i = hand.length; i < (sp.handCount ?? hand.length); i++) place(takeAny(), "hand");
    // Eddies: face-down cards (identity unknown unless shown).
    let ready = 0;
    let spent = 0;
    for (const c of sp.eddies ?? []) {
      const card = place(c.cardId && !c.faceDown ? takeKnown(c) : takeAny(), "eddieArea", c);
      if (!card) continue;
      card.meta.faceDown = c.faceDown !== false;
      card.meta.spent = !!c.exhausted;
      if (c.exhausted) spent++;
      else ready++;
    }
    // Deck: everything else (its order is unknown to the viewer anyway).
    for (const list of pools.values()) for (const id of list) place(id, "deck");
    // Cards known to come off the top next (withLaterKnowledge): first in the deck, in that order.
    if (sp.deckTop?.length) {
      const top: string[] = [];
      for (const cardId of sp.deckTop) {
        const def = simSlug(cardId) ? catalog().bySlug(simSlug(cardId)!) : undefined;
        if (!def) continue;
        const i = zones.deck!.findIndex((id) => s.G.cardIndex[id]!.definitionId === def.id);
        if (i >= 0) top.push(zones.deck!.splice(i, 1)[0]!);
        // The guessed list has no copy left (Evelyn Parker drew a second Peace Offering): the last card of the
        // deck, a guess as well, is that card.
        else if (zones.deck!.length) {
          const id = zones.deck!.pop()!;
          s.G.cardIndex[id]!.definitionId = def.id as never;
          top.push(id);
        }
      }
      zones.deck = [...top, ...zones.deck!];
    }
    // A Legend on none of the shown places has left the game (Go Solo, then off the field): never in the deck.
    for (const id of legendPool) place(id, "removedFromGame");
    // More cards left than the site's deck count: the rest was removed from the game.
    while (typeof sp.deckCount === "number" && zones.deck!.length > sp.deckCount) {
      const id = zones.deck!.pop()!;
      s.G.cardIndex[id]!.zone = "removedFromGame" as never;
      zones.removedFromGame!.push(id);
    }

    ps.zones = zones as never;
    ps.eddieCardIds = [...zones.eddieArea!] as never;
    ps.eddies = ready;
    ps.spentEddies = spent;
    ps.soldThisTurn = pid === activePid ? !!sp.soldCardThisTurn : false;
    ps.calledLegendThisTurn = pid === activePid ? !!sp.calledLegendThisTurn : false;
    ps.calledLegendThisRivalTurn = false;
    ps.firstPlayer = game.firstPlayerId === simPid;
    ps.mulliganDone = true;
  }

  // Gig dice: back to their owners' Fixer areas, then the snapshot's Gigs (with values and stolen dice).
  const diceByOwner = new Map<string, string[]>();
  for (const die of Object.values(s.G.gigDice)) {
    die.location = "fixerArea";
    die.faceValue = 0;
    const list = diceByOwner.get(die.ownerId as string) ?? [];
    list.push(die.id as string);
    diceByOwner.set(die.ownerId as string, list);
  }
  for (const pid of ["p1", "p2"]) {
    s.G.players[pid]!.gigArea = [];
    s.G.players[pid]!.fixerArea = [...(diceByOwner.get(pid) ?? [])] as never;
  }
  for (const [simPid, pid] of Object.entries(pidOf)) {
    for (const d of players[simPid]!.gigDice ?? []) {
      const owner = pidOf[d.originalOwnerId ?? simPid] ?? pid;
      const type = (d.label ?? `d${d.sides ?? 0}`).toLowerCase();
      const fixer = s.G.players[owner]!.fixerArea as string[];
      const dieId = fixer.find((id) => (s.G.gigDice[id]!.dieType as string).toLowerCase() === type);
      if (!dieId) return { ok: false, reason: `Unknown Gig die ${type}` };
      fixer.splice(fixer.indexOf(dieId), 1);
      const die = s.G.gigDice[dieId]!;
      die.location = "gigArea";
      die.faceValue = d.value ?? 1;
      // In the engine a Gig belongs to whoever holds it now (a stolen die changes owner).
      die.ownerId = pid as never;
      (s.G.players[pid]!.gigArea as string[]).push(dieId);
    }
  }

  // Turn.
  const viewer = createPlayerId("p1");
  const tm = s.G.turnMetadata;
  tm.activePlayerId = activePid as PlayerId;
  tm.turnNumber = game.turnNumber ?? tm.turnNumber;
  tm.overtimeActive = !!game.overtime;
  tm.gigTakenThisTurn = phase === "main";
  tm.playedCardTypesThisTurn = {};
  tm.pendingChoice = undefined;
  tm.abilityFiredThisTurn = [];
  tm.firstTimeEventsThisTurn = [];
  tm.triggerQueue = [];
  tm.currentTrigger = undefined;
  tm.suspendedEndTurn = undefined;
  s.G.overtime = !!game.overtime;
  s.G.gamePhase = phase;
  s.G.attackState = null;
  s.G.gameEnded = false;
  s.G.winnerId = null;
  s.G.winReason = null;
  s.G.effectBag = [];
  s.G.activeEffects = [];
  if (phase === "start") {
    // Start Phase: roll one of your Fixer dice (CR 8.6.5).
    // Only the dice the site lets you roll now (e.g. not the d20 early on).
    const rollable = new Set((players[me]!.dicePool ?? []).filter((d) => d.canRoll).map((d) => (d.label ?? `d${d.sides}`).toLowerCase()));
    const allowed = (s.G.players.p1!.fixerArea as string[]).filter((id) => !rollable.size || rollable.has((s.G.gigDice[id]!.dieType as string).toLowerCase()));
    if (!allowed.length) return { ok: false, reason: "No Fixer die to roll" };
    tm.pendingChoice = { type: "gainGig", chooserId: viewer, effectId: "start-phase", payload: { allowedDieIds: [...allowed] } } as never;
  }
  recomputeActiveEffects(s);
  // Power changes for this turn that the site shows (a Program, a Legend's ability, an attack bonus…): the
  // table was rebuilt without them, so each difference is added back as a power effect until the end of the turn.
  for (const [simPid] of Object.entries(pidOf))
    for (const c of players[simPid]?.field ?? []) {
      if (typeof c.power !== "number" || !c.id) continue;
      const id = [...simIdOf].find(([, sim]) => sim === c.id)?.[0];
      if (!id || s.G.cardIndex[id]?.zone !== "field") continue;
      const diff = c.power - getEffectivePowerFromCatalog(s, id, engineCat);
      if (!diff || Math.abs(diff) > 30) continue;
      s.G.activeEffects.push({
        id: `e${s.G.nextEffectId++}`,
        sourceCardId: id as never,
        targetCardId: id as never,
        kind: "powerModifier",
        powerModifier: diff,
        duration: "turn",
        origin: "imperative",
        abilityIndex: 0,
      } as never);
    }
  // Cheaper cards this turn (e.g. Alt Cunningham: "Your next Program this turn plays for -1 €$ for each friendly
  // min Gig"): the site shows the cost to pay now (playCost) for each card in your hand; the difference to our
  // engine's cost is added back as a reduction for the rest of the turn, once, on cards of that type, colour and cost.
  if (phase === "main" && !activeSim) {
    const done = new Set<string>();
    for (const c of players[me]?.hand ?? []) {
      if (typeof c.playCost !== "number" || !c.id) continue;
      const id = [...simIdOf].find(([, sim]) => sim === c.id)?.[0];
      const d = id ? engineCat.get(s.G.cardIndex[id]!.definitionId) : undefined;
      if (!id || !d) continue;
      const diff = computeEffectiveCost(s, id as never, "p1" as PlayerId) - c.playCost;
      const key = `${d.type}:${d.color}:${d.cost}:${diff}`;
      if (diff <= 0 || diff > 15 || done.has(key)) continue;
      done.add(key);
      s.G.activeEffects.push({
        id: `e${s.G.nextEffectId++}`,
        sourceCardId: id as never,
        targetCardId: id as never,
        kind: "costModifier",
        costModifier: { reducer: "flat", amount: diff, min: 0 },
        appliesTo: { selector: "card", controller: "friendly", zones: ["hand"], cardTypes: [d.type], ...(d.color ? { colors: [d.color] } : {}), minCost: d.cost ?? 0, maxCost: d.cost ?? 0 },
        playerId: "p1",
        remainingUses: 1,
        duration: "turn",
        origin: "imperative",
        abilityIndex: 0,
      } as never);
    }
  }
  // Which Units can still attack this turn: the site says it for each Unit (canDeclareAttackThisTurn). Things the
  // table cannot show are set to agree with it: a Program played this turn (some Units attack only then), or a
  // "can't attack" for the rest of this turn (an effect, or a Unit that was readied after it attacked).
  if (phase === "main") {
    const activeKey = Object.keys(pidOf).find((k) => pidOf[k] === activePid);
    const attackers = () =>
      new Set(
        legalActions(s, activePid as PlayerId)
          .filter((a) => a.move === "attackRival" || a.move === "attackUnit")
          .map((a) => (a.args as { attackerId?: string } | undefined)?.attackerId),
      );
    let can = attackers();
    for (const c of players[activeKey ?? ""]?.field ?? []) {
      if (typeof c.canDeclareAttackThisTurn !== "boolean" || !c.id || c.exhausted) continue;
      const id = [...simIdOf].find(([, sim]) => sim === c.id)?.[0];
      if (!id || s.G.cardIndex[id]?.zone !== "field") continue;
      if (c.canDeclareAttackThisTurn && !can.has(id)) {
        if (getEffectiveRules(s, id).includes("requiresProgramPlayedThisTurn" as never)) {
          const played = (tm.playedCardTypesThisTurn as Record<string, string[]>)[activePid] ?? [];
          (tm.playedCardTypesThisTurn as Record<string, string[]>)[activePid] = [...played, "program"];
        } else s.G.cardIndex[id]!.meta.hasLag = false;
        can = attackers();
      } else if (!c.canDeclareAttackThisTurn && can.has(id)) {
        s.G.activeEffects.push({ id: `e${s.G.nextEffectId++}`, sourceCardId: id as never, targetCardId: id as never, kind: "grantRule", rule: "cantAttack", duration: "turn", origin: "imperative", abilityIndex: 0 } as never);
        can = attackers();
      }
    }
  }
  const moves = legalActions(s, activePid as PlayerId);
  if (!moves.length) return { ok: false, reason: "No move found" };
  // No END TURN on the site (e.g. a Unit that must attack this turn, from an effect the table does not show):
  // the coach does not offer Pass Turn.
  const primary = snap.controls?.primaryActions;
  if (phase === "main" && !activeSim && Array.isArray(primary) && !primary.includes("end_turn") && moves.some((m) => m.move !== "passPhase")) {
    return withNotes({ ok: true, state: s, viewer, simIdOf, only: moves.filter((m) => m.move !== "passPhase").map((m) => coachKey(m.move, m.args)) });
  }
  return withNotes({ ok: true, state: s, viewer, simIdOf });
}
