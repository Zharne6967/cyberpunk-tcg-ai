import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildPlayerPrompt, filterMatchView, getEffectivePowerFromCatalog } from "@tcg/cyberpunk-engine";
import { getCatalog } from "@cpai/core";
import { legalActions } from "../ismcts/actions.ts";
import { coachAdvice } from "../coach.ts";
import { convertSimSnapshot, seenOf, simCoachAllowed, simDecision, siteButton, type SimPending, type SimSnapshot } from "./ctcg-sim.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as SimSnapshot;

describe("cyberpunk-tcg-sim.online snapshot → engine (extension coach)", () => {
  const snap = fixture("tutorial-main-t1");

  it("works only where the site allows it", () => {
    expect(simCoachAllowed(snap).allowed).toBe(true);
    const net = (room: Record<string, unknown>) => simCoachAllowed({ ...snap, room: { ...snap.room, mode: "network", ...room } });
    expect(net({ joinCode: "ABC123" }).allowed).toBe(true);
    expect(net({ joinCode: "ABC123", isQuickPlayRoom: true }).allowed).toBe(false);
    expect(net({ joinCode: "ABC123", isPublicLobby: true }).allowed).toBe(false);
    expect(net({ joinCode: "ABC123", rankedMatchId: "x" }).allowed).toBe(false);
    expect(net({ joinCode: "ABC123", tournamentId: "t" }).allowed).toBe(false);
    expect(net({ joinCode: null }).allowed).toBe(false);
    expect(net({ joinCode: "ABC123", matchCategory: "private", ranked: null, tournament: null, preRelease: null }).allowed).toBe(true);
    expect(net({ joinCode: "ABC123", matchCategory: "casual" }).allowed).toBe(false);
    expect(net({ joinCode: "ABC123", ranked: { season: 1 } }).allowed).toBe(false);
    expect(net({ joinCode: "ABC123", preRelease: { set: "x" } }).allowed).toBe(false);
    expect(simCoachAllowed({ ...snap, self: { playerId: "player1", role: "spectator" } }).allowed).toBe(false);
  });

  it("rebuilds the table: zones, Eddies, spent Legends, the rolled Gig", () => {
    const r = convertSimSnapshot(snap);
    if (!r.ok) throw new Error(r.reason);
    const s = r.state;
    const p1 = s.G.players.p1!;
    const p2 = s.G.players.p2!;
    expect(p1.zones.hand).toHaveLength(6);
    expect(p2.zones.hand).toHaveLength(6);
    expect(p1.zones.deck).toHaveLength(33);
    expect(p2.zones.deck).toHaveLength(34);
    expect(p1.zones.eddieArea).toHaveLength(1);
    expect(p1.eddies).toBe(1);
    expect(p1.soldThisTurn).toBe(true);
    expect(p1.zones.legendArea.map((id) => s.G.cardIndex[id as string]!.meta.spent)).toEqual([true, true, false]);
    expect(p1.gigArea).toHaveLength(1);
    expect(s.G.gigDice[p1.gigArea[0] as string]!.faceValue).toBe(3);
    expect(p1.fixerArea).toHaveLength(5);
    expect(s.G.gamePhase).toBe("main");
    // Our hand = the site's hand, card by card.
    const view = filterMatchView(s, r.viewer);
    const hand = (view.players.p1!.zones.hand as { cardName: string }[]).map((c) => c.cardName).sort();
    expect(hand).toEqual(snap.players!.player1!.hand!.map((c) => c.name!.split(":")[0]).sort());
    // Every card is somewhere exactly once.
    const all = Object.values(s.G.players).flatMap((p) => Object.values(p.zones).flat());
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(Object.keys(s.G.cardIndex).length);
  });

  it("the moves our engine allows match the site's (2 €$ available: Bombus yes, Dexter no)", () => {
    const r = convertSimSnapshot(snap);
    if (!r.ok) throw new Error(r.reason);
    const prompt = buildPlayerPrompt(r.state, r.viewer);
    expect(prompt.status).toBe("action");
    const nameOf = (id: unknown) => getCatalog().engineCatalog.get(r.state.G.cardIndex[id as string]!.definitionId)!.name;
    const plays = new Set(
      legalActions(r.state, r.viewer)
        .filter((a) => a.move === "playCard" && !a.args!.attachToId)
        .map((a) => nameOf(a.args!.cardId)),
    );
    expect(plays.has("Secondhand Bombus")).toBe(true);
    expect(plays.has("Dexter DeShawn")).toBe(false);
    // Sold already this turn: no Sell a Card.
    expect(legalActions(r.state, r.viewer).some((a) => a.move === "sellCard")).toBe(false);
  });

  it("the coach gives advice for the converted position", () => {
    const r = convertSimSnapshot(snap);
    if (!r.ok) throw new Error(r.reason);
    const advice = coachAdvice({ stateID: 0, viewer: r.viewer as string, world: r.state, remembered: [] }, { iterations: 60, timeMs: 20_000, seed: "x" });
    expect(advice.moves.length).toBeGreaterThan(0);
    expect(advice.moves[0]!.label).toMatch(/Play a Card|Call a Legend|Pass Turn|Attack/);
  }, 60_000);

  // Real states from a Solo game against the site's AI (turn 3; turn 5 right after an attack).
  for (const name of ["solo-main-t3", "solo-after-attack-t5"]) {
    it(`${name}: our engine offers exactly the site's actions for every card in hand`, () => {
      const s = fixture(name);
      const hand = s.players!.player1!.hand as unknown as { name: string; actions?: string[] }[];
      expect(simDecision(s)).toEqual({ kind: "main" });
      const r = convertSimSnapshot(s);
      if (!r.ok) throw new Error(r.reason);
      const cat = getCatalog().engineCatalog;
      const nameOf = (id: unknown) => cat.get(r.state.G.cardIndex[id as string]!.definitionId)!.name;
      const legal = legalActions(r.state, r.viewer);
      const ours = (move: string) => new Set(legal.filter((a) => a.move === move).map((a) => nameOf(a.args!.cardId)));
      const site = (type: string) => new Set(hand.filter((c) => c.actions?.includes(type)).map((c) => c.name.split(":")[0]!));
      expect(ours("playCard")).toEqual(site("play_card"));
      expect(ours("sellCard")).toEqual(site("sell_card"));
      expect(legal.some((a) => a.move === "passPhase")).toBe(true);
    });
  }

  it("after an attack the site keeps turnStep \"attack\": still your Main Phase (the coach used to stop here)", () => {
    const s = fixture("solo-after-attack-t5");
    expect(s.game!.turnStep).toBe("attack");
    const r = convertSimSnapshot(s);
    if (!r.ok) throw new Error(r.reason);
    // Dexter already attacked (spent), the stolen d4 counts as your Gig.
    expect(r.state.G.players.p1!.gigArea).toHaveLength(4);
    const advice = coachAdvice({ stateID: 0, viewer: "p1", world: r.state, remembered: [] }, { iterations: 60, timeMs: 20_000, seed: "y" });
    expect(advice.moves.length).toBeGreaterThan(0);
  }, 60_000);

  it("Start Phase: only the dice the site lets you roll", () => {
    const s = fixture("solo-main-t3");
    const start: SimSnapshot = {
      ...s,
      game: { ...s.game, turnStep: "ready_roll", turnStepLabel: "Start Phase" },
      players: { ...s.players, player1: { ...s.players!.player1!, dicePool: s.players!.player1!.dicePool!.map((d) => ({ ...d, canRoll: d.label === "d4" || d.label === "d6" })) } },
    };
    expect(simDecision(start)).toEqual({ kind: "start" });
    const r = convertSimSnapshot(start);
    if (!r.ok) throw new Error(r.reason);
    const allowed = (r.state.G.turnMetadata.pendingChoice as { payload: { allowedDieIds: string[] } }).payload.allowedDieIds;
    expect(allowed.map((id) => r.state.G.gigDice[id]!.dieType).sort()).toEqual(["d4", "d6"]);
  });

  it("choices on the site: yours are advised, the rival's are waited for", () => {
    const s = fixture("solo-main-t3");
    expect(simDecision({ ...s, controls: { pending: { type: "gig_increase_choice", stepLabel: "CHOOSE GIG", actorId: "player1" } } })).toEqual({ kind: "choice", label: "Choose gig" });
    expect(simDecision({ ...s, controls: { pending: { type: "defense", stepLabel: "CHOOSE RESPONSE", actorId: "player2" } } })).toEqual({ kind: "wait", reason: "Rival is choosing" });
  });

  // Recorded in a Play Vs AI game (2026-11-09): who goes first, the opening hand, Afterparty at Lizzie's.
  const live = JSON.parse(readFileSync(new URL("./fixtures/setup-and-choice.json", import.meta.url), "utf8")) as Record<"order" | "mulligan" | "main" | "choice", SimSnapshot>;
  const moves = (r: ReturnType<typeof convertSimSnapshot>) => (r.ok ? legalActions(r.state, r.viewer).map((a) => a.move).sort() : []);

  it("who goes first: your choice between going first and second", () => {
    expect(simDecision(live.order)).toEqual({ kind: "order" });
    const r = convertSimSnapshot(live.order, "t");
    expect(moves(r)).toEqual(["resolveFirstPlayer", "resolveFirstPlayer"]);
  });

  it("opening hand: keep or mulligan exactly the hand the site shows", () => {
    expect(simDecision(live.mulligan)).toEqual({ kind: "mulligan" });
    const r = convertSimSnapshot(live.mulligan, "t");
    expect(moves(r)).toEqual(["keepHand", "mulligan"]);
    if (!r.ok) return;
    const catalog = getCatalog().engineCatalog;
    const hand = r.state.G.players.p1!.zones.hand.map((id) => catalog.get(r.state.G.cardIndex[id as string]!.definitionId)!.slug).sort();
    expect(hand).toEqual(live.mulligan.players!.player1!.hand!.map((c) => c.cardId!.replace(/_/g, "-")).sort());
    expect(r.state.G.players.p1!.zones.deck.length + hand.length).toBe(40);
    // The other player's turn to decide: nothing for you yet.
    expect(simDecision({ ...live.mulligan, controls: { ...live.mulligan.controls, canKeepOpeningHand: false, canMulligan: false } })).toEqual({ kind: "wait", reason: "Rival decides on the opening hand" });
  });

  it("a choice from your card: replayed from your last Main Phase, then the coach ranks the options", () => {
    expect(convertSimSnapshot(live.choice, "t")).toEqual({ ok: false, reason: "Your choice: Choose gig" });
    const r = convertSimSnapshot(live.choice, "t", [live.main]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.state.G.turnMetadata.pendingChoice?.chooserId).toBe("p1");
    expect(moves(r)).toContain("resolveAdjustGig");
    const advice = coachAdvice({ stateID: 0, viewer: "p1", world: r.state, remembered: [] }, { iterations: 120, timeMs: 3000, seed: "t" });
    expect(advice.moves.length).toBeGreaterThan(1);
    expect(advice.moves.some((m) => /Adjust|adjustment/.test(m.label))).toBe(true);
  });

  // Turn 5 of the same game: Delamain Cab attacks; the site asks for the target, then which Gig to steal.
  const atk = JSON.parse(readFileSync(new URL("./fixtures/attack-choices.json", import.meta.url), "utf8")) as { mainT5: SimSnapshot; attackTargetPending: object; stealPending: object };
  const mainT5 = { ...atk.mainT5, room: { ...atk.mainT5.room, deckSelections: live.main.room!.deckSelections } } as SimSnapshot;
  const withPending = (pending: object, patch: (s: SimSnapshot) => void = () => {}) => {
    const s = structuredClone(mainT5);
    s.controls = { pending: pending as never, primaryActions: [] };
    patch(s);
    return s;
  };

  it("attack target: the coach ranks only this attacker's attacks", () => {
    const r = convertSimSnapshot(withPending(atk.attackTargetPending), "t", [mainT5]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.only?.length).toBe(2);
    expect(r.only!.every((k) => /^attack(Rival|Unit)/.test(k))).toBe(true);
    const advice = coachAdvice({ stateID: 0, viewer: "p1", world: r.state, remembered: [] }, { iterations: 200, timeMs: 4000, seed: "t", only: r.only });
    expect(advice.moves.length).toBe(2);
    expect(advice.moves.every((m) => m.move === "attackRival" || m.move === "attackUnit")).toBe(true);
  });

  it("attack target with a Gear in hand: still only the attacks, never the Gear onto the attacker (reported)", () => {
    // The reported game: Rockn' Rockerboy attacking, Mantis Blades and Satori in hand; the tip was "Play a Card:
    // Mantis Blades → Rockn' Rockerboy" while the site asked for the target. Here: Mandibular Upgrade in hand.
    const withGear = structuredClone(mainT5);
    const me = withGear.self!.playerId!;
    withGear.players![me]!.hand!.push({ id: "gear-in-hand", cardId: "mandibular_upgrade", name: "Mandibular Upgrade", type: "Gear", zone: "hand", faceDown: false });
    withGear.players![me]!.handCount = withGear.players![me]!.hand!.length;
    const pending = structuredClone(withGear);
    pending.controls = { pending: atk.attackTargetPending as never, primaryActions: [] };
    const r = convertSimSnapshot(pending, "t", [withGear]);
    if (!r.ok) throw new Error(r.reason);
    expect(r.only?.length).toBe(2);
    expect(r.only!.every((k) => /^attack(Rival|Unit)/.test(k))).toBe(true);
  });

  it("which Gig to steal: the attack is replayed through the rival letting it in", () => {
    const steal = withPending(atk.stealPending, (s) => {
      s.game!.turnStep = "attack";
      const cab = s.players!.player1!.field![0]!;
      cab.exhausted = true;
      cab.effects = ["spent"];
    });
    const r = convertSimSnapshot(steal, "t", [mainT5]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.only).toBeUndefined();
    expect(r.state.G.turnMetadata.pendingChoice?.chooserId).toBe("p1");
    const options = legalActions(r.state, r.viewer);
    expect(options.length).toBe(2);
    const advice = coachAdvice({ stateID: 0, viewer: "p1", world: r.state, remembered: [] }, { iterations: 200, timeMs: 4000, seed: "t" });
    expect(advice.moves.length).toBe(2);
  });

  // Turn 7 of another game: the rival's MT0D12 Flathead makes a Gig attack; you may block, call, use a Quick card or pass.
  const defense = JSON.parse(readFileSync(new URL("./fixtures/defense.json", import.meta.url), "utf8")) as SimSnapshot;

  it("React Step: the rival's attack is rebuilt and your responses are ranked", () => {
    expect(simDecision(defense)).toEqual({ kind: "choice", label: "Choose response" });
    const r = convertSimSnapshot(defense, "t");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.state.G.attackState?.step).toBe("react");
    const ms = legalActions(r.state, r.viewer).map((a) => a.move);
    expect(ms).toContain("useBlocker");
    expect(ms.filter((m) => m === "callLegend").length).toBe(3); // the site offers CALL L1–L3 too
    const advice = coachAdvice({ stateID: 0, viewer: "p1", world: r.state, remembered: [] }, { iterations: 200, timeMs: 4000, seed: "t" });
    expect(advice.moves.length).toBe(3);
  });

  it("the coach's move becomes the site's button", () => {
    const pend = (s: SimSnapshot) => s.controls!.pending as SimPending;
    const d = pend(defense);
    expect(siteButton("useBlocker", "[BLOCKER]: Secondhand Bombus", d)).toBe("BLOCK Secondhand Bombus");
    expect(siteButton("resolveAttack", "Pass", d)).toBe("PASS");
    expect(siteButton("callLegend", "Call a Legend (2)", d)).toBe("CALL L2");
    expect(siteButton("playCard", "Play a Card: Reboot Optics", d)).toBe("USE QUICK");
    const t = atk.attackTargetPending as SimPending;
    expect(siteButton("attackRival", "Attack: Delamain Cab → Rival Gig area", t)).toBe("RIVAL GIGS");
    expect(siteButton("attackUnit", "Attack: Delamain Cab → Evelyn Parker: Scheming Siren", t)).toBe("Evelyn Parker: Scheming Siren");
    expect(siteButton("resolveStealGigs", "Steal: D4 (3)", atk.stealPending as SimPending)).toBe("TAKE D4 3");
    expect(siteButton("resolveStealGigs", "Steal: D6 (4)", atk.stealPending as SimPending)).toBe("TAKE D6 4");
    // Afterparty at Lizzie's, in the site's three steps.
    const adjust = "Adjust: D4 (4) → 3";
    expect(siteButton("resolveAdjustGig", adjust, pend(live.choice))).toBe("TARGET FRIENDLY D4 4");
    expect(siteButton("resolveAdjustGig", adjust, { type: "afterparty_choice", options: ["PLUS", "MINUS"] })).toBe("MINUS");
    expect(siteButton("resolveAdjustGig", adjust, { type: "afterparty_choice", options: ["1"] })).toBe("1");
    expect(siteButton("playCard", "Play a Card: Psycho Squad", null)).toBeNull();
  });

  it("the opening hand gets win chances from playouts", () => {
    const r = convertSimSnapshot(live.mulligan, "t");
    if (!r.ok) throw new Error(r.reason);
    const advice = coachAdvice({ stateID: 0, viewer: "p1", world: r.state, remembered: [] }, { iterations: 60, timeMs: 5000, seed: "t" });
    expect(advice.moves.map((m) => m.label).sort()).toEqual(["Keep", "Mulligan"]);
    expect(advice.moves.every((m) => m.winRate !== null)).toBe(true);
  }, 30_000);

  it("explains when it cannot help", () => {
    expect(convertSimSnapshot({ ...snap, game: { ...snap.game, activePlayerId: "player2" } })).toEqual({ ok: false, reason: "Rival's turn" });
  });

  it("plays on when the site hides the deck lists: your pasted list, the likeliest meta list for the rival", () => {
    const me = snap.self!.playerId!;
    const rival = Object.keys(snap.players!).find((p) => p !== me)!;
    const mine = snap.room!.deckSelections![me]!;
    // Rival's list hidden: guessed from the meta reports, holding every card of the rival on the table.
    const hidden = convertSimSnapshot({ ...snap, room: { ...snap.room, deckSelections: { [me]: mine } } });
    if (!hidden.ok) throw new Error(hidden.reason);
    expect(hidden.notes?.join(" ")).toMatch(/Rival's list is hidden/);
    const seen = seenOf(snap.players![rival]);
    const rivalDefs = Object.values(hidden.state.G.cardIndex)
      .filter((c) => (c.ownerId as string) === "p2")
      .map((c) => getCatalog().engineCatalog.get(c.definitionId)!.slug);
    for (const slug of [...seen.legends, ...Object.keys(seen.cards)]) expect(rivalDefs).toContain(slug);
    // Both hidden, your list pasted in the extension: yours is used (and holds your hand).
    const pasted = { id: "x", name: "x", legends: mine.deckLegendIds!.map((l) => l.replace(/_/g, "-")), main: Object.fromEntries(Object.entries(mine.deckCardQuantities!).map(([k, n]) => [k.replace(/_/g, "-"), n])) };
    const both = convertSimSnapshot({ ...snap, room: { ...snap.room, deckSelections: {} } }, "x", [], undefined, { mine: pasted });
    if (!both.ok) throw new Error(both.reason);
    expect(both.notes?.join(" ")).toMatch(/the one you pasted/);
    const hand = (filterMatchView(both.state, both.viewer).players.p1!.zones.hand as { cardName: string }[]).map((c) => c.cardName).sort();
    expect(hand).toEqual(snap.players![me]!.hand!.map((c) => c.name!.split(":")[0]).sort());
  });

  it("keeps this turn's power changes the site shows (a Program, a Legend's ability)", () => {
    const base = fixture("solo-main-t3");
    const plain = convertSimSnapshot(base);
    if (!plain.ok) throw new Error(plain.reason);
    // A Unit of either player on the table, with the power our engine gives it.
    const [engineId, simId] = [...plain.simIdOf].find(([id]) => plain.state.G.cardIndex[id]!.zone === "field" && getCatalog().engineCatalog.get(plain.state.G.cardIndex[id]!.definitionId)!.type === "unit")!;
    const before = getEffectivePowerFromCatalog(plain.state, engineId, getCatalog().engineCatalog);
    const boosted = structuredClone(base);
    for (const pl of Object.values(boosted.players!)) for (const c of pl.field ?? []) if (c.id === simId) c.power = before + 2;
    const r = convertSimSnapshot(boosted);
    if (!r.ok) throw new Error(r.reason);
    expect(getEffectivePowerFromCatalog(r.state, engineId, getCatalog().engineCatalog)).toBe(before + 2);
  });

  it("never tips Gear onto a Legend that stays in the Legend area (Mandibular Upgrade on River Ward, turn 1)", () => {
    const base = fixture("river-gear-t1");
    // As in the reported game: one face-down Legend spent for the Call, River Ward face-up, 1 Eddie.
    const spent = structuredClone(base);
    spent.players!.player1!.legends![1]!.exhausted = true;
    for (const snap of [base, spent]) {
      const r = convertSimSnapshot(snap);
      if (!r.ok) throw new Error(r.reason);
      const advice = coachAdvice({ stateID: 0, viewer: r.viewer as string, world: r.state, remembered: [] }, { iterations: 1500, timeMs: 60_000, seed: "river" });
      expect(advice.moves.map((m) => m.label).join(" | ")).not.toMatch(/→ River Ward/);
    }
  }, 60_000);
});
