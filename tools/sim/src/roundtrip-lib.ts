/**
 * Read-back check of the extension (pnpm roundtrip, roundtrip.test.ts): positions from bot games in our
 * engine are written out the way cyberpunk-tcg-sim.online shows them to the player (its snapshot, after the
 * extension's page script), read back with convertSimSnapshot, and compared with the original: the moves
 * the player has (by card, zone and die), the power of every card on the table, Gigs, Eddies and hands.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { LocalEngine, computeEffectiveCost, createMatchState, createPlayerId, getEffectivePowerFromCatalog, type MatchState, type PlayerId } from "@tcg/cyberpunk-engine";
import { deckFromText, getCatalog, toEngineDeckList, type Deck } from "@cpai/core";
import { coachKey } from "@cpai/core/protocol";
import { decideBotCommand, ensureRegistry } from "../../../packages/ai/src/decide.ts";
import { actorOf, legalActions, type Action } from "../../../packages/ai/src/ismcts/actions.ts";
import { convertSimSnapshot } from "../../../packages/ai/src/external/ctcg-sim.ts";
import type { SimCard, SimSnapshot } from "../../../packages/ai/src/external/ctcg-sim-rules.ts";
import type { SimMeta } from "../../../packages/ai/src/external/sim-meta.ts";
import meta from "../../../data/meta/sim-meta.json" with { type: "json" };

const cat = () => getCatalog().engineCatalog;
type Def = { slug: string; name: string; displayName?: string; type: string };
const def = (s: MatchState, id: string) => cat().get(s.G.cardIndex[id]!.definitionId) as unknown as Def;
const sim = (slug: string) => slug.replace(/-/g, "_");
const TYPE: Record<string, string> = { unit: "Unit", gear: "Gear", program: "Program", legend: "Legend" };

/** The position as the site would show it to `viewer` (fields the extension's page script keeps). */
export function toSimSnapshot(s: MatchState, viewer: string, decks: Record<string, Deck>, firstOwner: Map<string, string> = new Map()): SimSnapshot {
  const rival = Object.keys(s.G.players).find((p) => p !== viewer)!;
  const key: Record<string, string> = { [viewer]: "player1", [rival]: "player2" };
  const card = (id: string, extra: Partial<SimCard> = {}): SimCard => {
    const d = def(s, id);
    return { id, cardId: sim(d.slug), name: d.displayName ?? d.name, type: TYPE[d.type] ?? d.type, faceDown: false, ...extra };
  };
  const pending = s.G.turnMetadata.pendingChoice as { type?: string; payload?: { allowedDieIds?: string[] } } | undefined;
  const players: SimSnapshot["players"] = {};
  const active = s.G.turnMetadata.activePlayerId as string;
  const canAttack = new Set(
    legalActions(s, active as PlayerId)
      .filter((a) => a.move === "attackRival" || a.move === "attackUnit")
      .map((a) => (a.args as { attackerId?: string } | undefined)?.attackerId),
  );
  for (const [pid, p] of Object.entries(s.G.players)) {
    const z = p.zones as unknown as Record<string, string[]>;
    const mine = pid === viewer;
    const field = z.field!.filter((id) => !s.G.cardIndex[id]!.meta.attachedToId).map((id) => {
      const m = s.G.cardIndex[id]!.meta;
      return card(id, {
        zone: "field",
        exhausted: m.spent,
        canDeclareAttackThisTurn: pid === active && canAttack.has(id),
        power: getEffectivePowerFromCatalog(s, id, cat()),
        effects: m.hasLag ? ["lag"] : [],
        attachments: m.attachedGearIds.map((g) => card(g as string, { zone: "field", power: getEffectivePowerFromCatalog(s, g as string, cat()) })),
      });
    });
    players[key[pid]!] = {
      id: key[pid],
      hand: mine ? z.hand!.map((id) => card(id, { zone: "hand", playCost: computeEffectiveCost(s, id as never, pid as PlayerId) })) : z.hand!.map((_, i) => ({ id: `${key[pid]}:hand:hidden:${i}`, faceDown: true, zone: "hand" })),
      handCount: z.hand!.length,
      field,
      legends: z.legendArea!.map((id, i) => {
        const m = s.G.cardIndex[id]!.meta;
        return m.faceDown
          ? { id, faceDown: true, exhausted: m.spent, slotIndex: i, zone: "legend" }
          : card(id, { zone: "legend", exhausted: m.spent, slotIndex: i, attachments: m.attachedGearIds.map((g) => card(g as string, { zone: "field" })) });
      }),
      eddies: z.eddieArea!.map((id) => {
        const m = s.G.cardIndex[id]!.meta;
        return m.faceDown === false ? card(id, { zone: "eddie", exhausted: m.spent }) : { id, faceDown: true, exhausted: m.spent, zone: "eddie" };
      }),
      trash: z.trash!.map((id) => card(id, { zone: "trash" })),
      deckCount: z.deck!.length,
      dicePool: (p.fixerArea as string[]).map((d) => {
        const die = s.G.gigDice[d]!;
        return { id: d, label: String(die.dieType).toLowerCase(), sides: Number(String(die.dieType).slice(1)), available: true, canRoll: mine && pending?.type === "gainGig" && (pending.payload?.allowedDieIds ?? []).includes(d) };
      }),
      gigDice: (p.gigArea as string[]).map((d) => {
        const die = s.G.gigDice[d]!;
        return { id: d, label: String(die.dieType).toLowerCase(), sides: Number(String(die.dieType).slice(1)), value: die.faceValue, originalOwnerId: key[firstOwner.get(d) ?? (die.ownerId as string)] };
      }),
      soldCardThisTurn: !!p.soldThisTurn,
      calledLegendThisTurn: !!p.calledLegendThisTurn,
    };
  }
  const sel = (d: Deck) => ({ deckLegendIds: d.legends.map(sim), deckCardQuantities: Object.fromEntries(Object.entries(d.main).map(([k, n]) => [sim(k), n])) });
  const start = pending?.type === "gainGig";
  return {
    room: { mode: "solo", matchCategory: "private", isPublicLobby: false, isQuickPlayRoom: false, joinCode: null, deckSelections: { player1: sel(decks[viewer]!), player2: sel(decks[rival]!) } },
    self: { playerId: "player1", role: "player", isSpectator: false },
    game: {
      stage: "player_turn",
      turnStep: start ? "ready_roll" : "play",
      turnStepLabel: start ? "Start Phase" : "Main Phase",
      turnNumber: s.G.turnMetadata.turnNumber,
      activePlayerId: key[s.G.turnMetadata.activePlayerId as string],
      firstPlayerId: key[Object.entries(s.G.players).find(([, p]) => p.firstPlayer)?.[0] ?? viewer],
      playerOrder: ["player1", "player2"],
      overtime: !!s.G.overtime,
      winnerId: null,
    },
    players,
    controls: { pending: null, primaryActions: !start && legalActions(s, active as PlayerId).some((a) => a.move === "passPhase") ? ["end_turn"] : [] },
  };
}

/** A move by what it does: card slugs and zones, die types and values, face-down Legends by slot. */
function sig(s: MatchState, a: Action): string {
  const show = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(show).sort().join(",")}]`;
    if (typeof v !== "string") return JSON.stringify(v);
    const c = s.G.cardIndex[v];
    if (c) {
      if (c.zone === "legendArea" && c.meta.faceDown) {
        const z = (s.G.players[c.ownerId as string]!.zones as unknown as Record<string, string[]>).legendArea!;
        return `facedown-legend#${z.indexOf(v)}`;
      }
      return `${def(s, v).slug}@${c.zone}${c.meta.spent ? "/spent" : ""}`;
    }
    const d = s.G.gigDice[v];
    if (d) return `${d.dieType}=${d.faceValue}@${d.location}`;
    return v;
  };
  const args = Object.entries(a.args ?? {})
    .sort(([x], [y]) => x.localeCompare(y))
    .map(([k, v]) => `${k}:${show(v)}`);
  return `${a.move}(${args.join(" ")})`;
}

function table(s: MatchState, viewer: string): string[] {
  const out: string[] = [];
  for (const [pid, p] of Object.entries(s.G.players)) {
    const who = pid === viewer ? "you" : "rival";
    const z = p.zones as unknown as Record<string, string[]>;
    for (const id of z.field!) out.push(`${who} field ${def(s, id).slug} power ${getEffectivePowerFromCatalog(s, id, cat())}${s.G.cardIndex[id]!.meta.spent ? " spent" : ""}${s.G.cardIndex[id]!.meta.hasLag ? " lag" : ""}`);
    out.push(`${who} gigs ${(p.gigArea as string[]).map((d) => `${s.G.gigDice[d]!.dieType}=${s.G.gigDice[d]!.faceValue}`).sort().join(" ")}`);
    out.push(`${who} eddies ready ${p.eddies} spent ${p.spentEddies} hand ${z.hand!.length} deck ${z.deck!.length} trash ${z.trash!.length}`);
    out.push(`${who} legends ${z.legendArea!.map((id) => (s.G.cardIndex[id]!.meta.faceDown ? "?" : def(s, id).slug) + (s.G.cardIndex[id]!.meta.spent ? "/spent" : "")).join(" ")}`);
  }
  return out.sort();
}

const diff = (a: string[], b: string[]) => {
  const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const ca = count(a);
  const cb = count(b);
  const missing = [...ca].filter(([k, n]) => (cb.get(k) ?? 0) < n).map(([k]) => k);
  const extra = [...cb].filter(([k, n]) => (ca.get(k) ?? 0) < n).map(([k]) => k);
  return { missing, extra };
};

/** Play `games` greedy games over `pool`, read every other decision back; the differences found. */
export function roundtrip(pool: Deck[], games: number, dump?: string): { positions: number; problems: Map<string, { n: number; example: string }> } {
  ensureRegistry();
  let positions = 0;
  let dumped = false;
  const problems = new Map<string, { n: number; example: string }>();
  const note = (kind: string, example: string) => {
    const cur = problems.get(kind) ?? { n: 0, example };
    cur.n++;
    problems.set(kind, cur);
  };
  for (let g = 0; g < games; g++) {
    const dA = pool[g % pool.length]!;
    const dB = pool[(g * 7 + 3) % pool.length]!;
    const p1 = createPlayerId("p1");
    const p2 = createPlayerId("p2");
    const engine = new LocalEngine(createMatchState({ players: [{ id: p1, name: "p1" }, { id: p2, name: "p2" }], catalog: cat(), deckLists: [toEngineDeckList(dA, "p1"), toEngineDeckList(dB, "p2")], seed: `rt-${g}` }));
    const decks = { p1: dA, p2: dB } as Record<string, Deck>;
    // The engine moves a stolen die to its new owner; the site keeps the original owner (originalOwnerId).
    const firstOwner = new Map(Object.values(engine.getState().G.gigDice).map((d) => [d.id as string, d.ownerId as string]));
    for (let step = 0; step < 1500; step++) {
      const s = engine.getState();
      if (s.G.gameEnded) break;
      const turn = actorOf(s);
      if (!turn) break;
      const pc = s.G.turnMetadata.pendingChoice as { type?: string } | undefined;
      const atDecision = s.G.gamePhase !== "setup" && !s.G.attackState && (turn.pid as string) === (s.G.turnMetadata.activePlayerId as string) && (!pc || pc.type === "gainGig");
      if (atDecision && step % 2 === 0) {
        positions++;
        const viewer = turn.pid as string;
        const snap = toSimSnapshot(s, viewer, decks, firstOwner);
        const conv = convertSimSnapshot(snap, `rt-${g}-${step}`);
        if (!conv.ok) note(`not read: ${conv.reason}`, `${dA.name} vs ${dB.name}, turn ${s.G.turnMetadata.turnNumber}`);
        else {
          const orig = legalActions(s, turn.pid).map((a) => sig(s, a));
          const allowed = conv.only ? new Set(conv.only) : null;
          const back = legalActions(conv.state, conv.viewer)
            .filter((a) => !allowed || allowed.has(coachKey(a.move, a.args)))
            .map((a) => sig(conv.state, a));
          const m = diff(orig, back);
          for (const x of m.missing) note(`move missing: ${x.replace(/\(.*/, "")}`, x);
          for (const x of m.extra) note(`extra move: ${x.replace(/\(.*/, "")}`, x);
          // A file with the first position whose moves differ, to look at.
          if (dump && (m.missing.length || m.extra.length) && !dumped) {
            dumped = true;
            writeFileSync(dump, JSON.stringify({ missing: m.missing, extra: m.extra, snapshot: snap, real: table(s, viewer), read: table(conv.state, conv.viewer as string), pending: s.G.turnMetadata.pendingChoice ?? null }, null, 1));
          }
          const t = diff(table(s, viewer), table(conv.state, conv.viewer as string));
          for (const x of t.missing) note(`table differs: ${x.split(" ").slice(0, 2).join(" ")}`, `real: ${x} | read: ${t.extra.find((y) => y.split(" ").slice(0, 3).join(" ") === x.split(" ").slice(0, 3).join(" ")) ?? t.extra.join("; ")}`);
        }
      }
      const d = decideBotCommand(s, turn.pid, "greedy", `rt-${g}-${step}`);
      if (!d || !engine.processCommand({ commandID: `c${step}`, move: d.move as never, input: d.args ? { args: d.args } : undefined }, turn.pid).success) break;
    }
  }
  return { positions, problems };
}

/** One list per Legend trio from the sim's meta reports. */
export function metaPool(): Deck[] {
  const seen = new Set<string>();
  return [...(meta as unknown as SimMeta).decks]
    .filter((d) => (seen.has(d.legends.join()) ? false : (seen.add(d.legends.join()), true)))
    .map((d, i) => ({ id: `meta-${i}`, name: d.name, legends: d.legends, main: d.main }));
}


/**
 * Choices: when a player's own move opens a choice for them (a card's effect target, which Gig to steal or
 * adjust, a card to discard…), the site shows the choice and its source card; the extension replays the move
 * from the last Main Phase position and must reach the same choice with the same options.
 */
export function choiceRoundtrip(pool: Deck[], games: number, dump?: string): { choices: number; rivalTurn: number; problems: Map<string, { n: number; example: string }> } {
  const dumped: Record<string, unknown> = {};
  ensureRegistry();
  let choices = 0;
  let rivalTurn = 0;
  const problems = new Map<string, { n: number; example: string }>();
  const note = (kind: string, example: string) => {
    const cur = problems.get(kind) ?? { n: 0, example };
    cur.n++;
    problems.set(kind, cur);
  };
  for (let g = 0; g < games; g++) {
    const dA = pool[g % pool.length]!;
    const dB = pool[(g * 5 + 2) % pool.length]!;
    const p1 = createPlayerId("p1");
    const p2 = createPlayerId("p2");
    const engine = new LocalEngine(createMatchState({ players: [{ id: p1, name: "p1" }, { id: p2, name: "p2" }], catalog: cat(), deckLists: [toEngineDeckList(dA, "p1"), toEngineDeckList(dB, "p2")], seed: `ch-${g}` }));
    const decks = { p1: dA, p2: dB } as Record<string, Deck>;
    const firstOwner = new Map(Object.values(engine.getState().G.gigDice).map((d) => [d.id as string, d.ownerId as string]));
    let lastMain: { viewer: string; snap: SimSnapshot } | null = null;
    // The same Main Phase position as the other player sees it (a choice of theirs in this turn starts there).
    let lastRival: { viewer: string; snap: SimSnapshot } | null = null;
    // Your React Step to the rival's attack, as the site shows it (your answer may open a choice: a Blocker's
    // effect, a called Legend's, a Quick card's).
    let lastDefense: { viewer: string; turn: number; snap: SimSnapshot } | null = null;
    // The moves since the last Main Phase position (for the dump).
    const moves: string[] = [];
    for (let step = 0; step < 1500; step++) {
      const s = engine.getState();
      if (s.G.gameEnded) break;
      const turn = actorOf(s);
      if (!turn) break;
      const viewer = turn.pid as string;
      const pc = s.G.turnMetadata.pendingChoice as { type?: string; chooserId?: string; payload?: { sourceCardId?: string } } | undefined;
      const active = s.G.turnMetadata.activePlayerId as string;
      if (s.G.gamePhase === "main" && !pc && !s.G.attackState && viewer === active) {
        lastMain = { viewer, snap: toSimSnapshot(s, viewer, decks, firstOwner) };
        moves.length = 0;
        const other = Object.keys(s.G.players).find((p) => p !== viewer)!;
        lastRival = { viewer: other, snap: toSimSnapshot(s, other, decks, firstOwner) };
      } else if (!pc && s.G.attackState?.step === "react" && viewer !== active) {
        const at = s.G.attackState;
        const snap = toSimSnapshot(s, viewer, decks, firstOwner);
        snap.game!.turnStep = "attack";
        snap.controls = { pending: { type: "defense", stepLabel: "CHOOSE RESPONSE", actorId: "player1", prompt: "", sourceCard: null, options: [], attackContext: { attackerId: at.attackerId as string, attackerPlayerId: "player2", targetId: (at.defenderId as string | null) ?? null, targetType: at.defenderId ? "unit" : "player" } }, primaryActions: [] };
        lastDefense = { viewer, turn: s.G.turnMetadata.turnNumber as number, snap };
      } else if (pc && pc.type !== "gainGig" && (viewer === active ? lastMain?.viewer === viewer : lastRival?.viewer === viewer) && pc.payload?.sourceCardId && s.G.cardIndex[pc.payload.sourceCardId]) {
        const defense = viewer !== active && lastDefense?.viewer === viewer && lastDefense.turn === s.G.turnMetadata.turnNumber ? [lastDefense.snap] : [];
        const befores = viewer === active ? [lastMain!.snap] : [...defense, lastRival!.snap];
        const tag = viewer === active ? "" : "rival’s turn: ";
        const real = legalActions(s, turn.pid);
        if (real.length > 1) {
          choices++;
          const snap = toSimSnapshot(s, viewer, decks, firstOwner);
          const src = pc.payload.sourceCardId;
          // The site's buttons name the cards to choose (approximation: card names, or the option's id).
          const labels = real.map((o) =>
            Object.values((o.args ?? {}) as Record<string, unknown>)
              .flat()
              .map((v) => (typeof v === "string" && s.G.cardIndex[v] ? (def(s, v).displayName ?? def(s, v).name) : typeof v === "string" && s.G.gigDice[v] ? `${s.G.gigDice[v]!.dieType} ${s.G.gigDice[v]!.faceValue}` : String(v)))
              .join(" "),
          );
          snap.controls = { pending: { type: pc.type ?? "", stepLabel: pc.type ?? "", actorId: "player1", prompt: "", sourceCard: { id: src, cardId: sim(def(s, src).slug) }, options: labels, attackContext: null }, primaryActions: [] };
          if (s.G.attackState) snap.game!.turnStep = "attack";
          const conv = convertSimSnapshot(snap, `ch-${g}-${step}`, befores);
          const what = `${tag}${pc.type} from ${def(s, src).slug}`;
          if (tag) rivalTurn++;
          const detail = () => ({
            real: real.map((a) => sig(s, a)),
            pending: s.G.turnMetadata.pendingChoice,
            legends: Object.fromEntries(Object.entries(s.G.players).map(([pid, pl]) => [pid, (pl.zones.legendArea as string[]).map((id) => ({ slug: def(s, id).slug, ...s.G.cardIndex[id]!.meta }))])),
            history: s.G.turnMetadata,
          });
          if (!conv.ok) {
            note(`choice not read: ${what}`, `${what}: ${conv.reason}`);
            if (dump && !dumped[`nr:${what}`]) dumped[`nr:${what}`] = { ...detail(), prev: befores, now: snap, seed: `ch-${g}-${step}`, moves: [...moves] };
          }
          else {
            const allowed = conv.only ? new Set(conv.only) : null;
            const back = legalActions(conv.state, conv.viewer).filter((a) => !allowed || allowed.has(coachKey(a.move, a.args)));
            // The real choice's options, compared by what they do (card slugs, zones, dice).
            const m = diff(
              real.map((a) => sig(s, a)),
              back.map((a) => sig(conv.state, a)),
            );
            if (m.missing.length || m.extra.length) {
              note(`choice options differ: ${what}`, `${what}: real ${m.missing.slice(0, 3).join(" ")} | read ${m.extra.slice(0, 3).join(" ")}`);
              if (dump && !dumped[`od:${what}`]) dumped[`od:${what}`] = { ...detail(), read: back.map((a) => sig(conv.state, a)), readPending: conv.state.G.turnMetadata.pendingChoice, prev: befores, now: snap, seed: `ch-${g}-${step}`, moves: [...moves] };
            }
          }
        }
      }
      const d = decideBotCommand(s, turn.pid, "greedy", `ch-${g}-${step}`);
      if (d) moves.push(`${turn.pid}: ${sig(s, d as Action)}`);
      if (!d || !engine.processCommand({ commandID: `c${step}`, move: d.move as never, input: d.args ? { args: d.args } : undefined }, turn.pid).success) break;
    }
  }
  if (dump) writeFileSync(dump, JSON.stringify(dumped, null, 1));
  return { choices, rivalTurn, problems };
}
