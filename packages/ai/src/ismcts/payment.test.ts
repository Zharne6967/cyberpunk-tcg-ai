import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LocalEngine, createMatchState, createPlayerId, type MatchState, type PlayerId } from "@tcg/cyberpunk-engine";
import { getCatalog, toEngineDeckList, type Deck } from "@cpai/core";
import { decideBotCommand, ensureRegistry } from "../decide.ts";
import { coachAdvice, paymentSourcesOf } from "../coach.ts";
import { actorOf, applyAction, legalActions } from "./actions.ts";
import { legendsSpentBy, paymentVariants, withoutPayment } from "./payment.ts";

ensureRegistry();
const p1 = createPlayerId("p1");
const p2 = createPlayerId("p2");
const deck = (id: string) => JSON.parse(readFileSync(new URL(`../../../../data/decks/${id}.json`, import.meta.url), "utf8")) as Deck;

/** Main-phase positions of greedy self-play where some move spends a Legend and another Legend could pay. */
function positions(seed: string, want: number): { s: MatchState; pid: PlayerId }[] {
  const engine = new LocalEngine(
    createMatchState({
      players: [
        { id: p1, name: "p1" },
        { id: p2, name: "p2" },
      ],
      catalog: getCatalog().engineCatalog,
      deckLists: [toEngineDeckList(deck("starter-the-heist"), "p1"), toEngineDeckList(deck("starter-embracing-power"), "p2")],
      seed,
    }),
  );
  const out: { s: MatchState; pid: PlayerId }[] = [];
  for (let i = 0; i < 600 && out.length < want; i++) {
    const s = engine.getState();
    if (s.G.winnerId) break;
    const t = actorOf(s);
    if (!t) break;
    if (s.G.gamePhase === "main" && t.prompt.status === "action" && legalActions(s, t.pid, t.prompt, () => 0.5).some((a) => paymentVariants(s, t.pid, a).length)) out.push({ s, pid: t.pid });
    const d = decideBotCommand(s, t.pid, "greedy", `${seed}:${i}`)!;
    engine.processCommand({ commandID: `c${i}`, move: d.move as never, input: d.args ? { args: d.args } : undefined }, t.pid);
  }
  return out;
}

describe("payment choice (which Legends pay)", () => {
  const found = ["pay-1", "pay-2", "pay-3", "pay-4", "pay-5", "pay-6"].flatMap((seed) => positions(seed, 4));

  it("self-play reaches positions where a move could be paid with other Legends", () => {
    expect(found.length).toBeGreaterThan(3);
  });

  it("each variant is legal, spends exactly the chosen Legends and the same Eddies, and differs from the engine's own payment", () => {
    let checked = 0;
    for (const { s, pid } of found) {
      for (const a of legalActions(s, pid, actorOf(s)!.prompt, () => 0.5)) {
        const auto = legendsSpentBy(s, pid, a)!;
        const autoPay = paymentSourcesOf(s, pid, a);
        const seen = new Set<string>();
        for (const v of paymentVariants(s, pid, a)) {
          const chosen = (v.args as { paymentSourceIds: string[] }).paymentSourceIds;
          expect(applyAction(s, pid, v)).not.toBeNull();
          const pay = paymentSourcesOf(s, pid, v)!;
          expect([...pay.legendIds].sort()).toEqual([...chosen].sort());
          expect(pay.eddies).toBe(autoPay?.eddies ?? 0);
          expect([...chosen].sort()).not.toEqual([...auto].sort());
          const key = [...chosen].sort().join(",");
          expect(seen.has(key)).toBe(false);
          seen.add(key);
          // The same command on the site (which does not name a payment).
          expect(withoutPayment(v.args)).toEqual(a.args);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(3);
  });

  it("the coach shows each move once, keyed like the site's command, with the Legends of the payment it ranked", () => {
    for (const { s, pid } of found.slice(0, 3)) {
      const advice = coachAdvice({ stateID: 0, viewer: pid, world: s, remembered: [] }, { iterations: 400, timeMs: 20000, seed: "pay" });
      const labels = advice.moves.map((m) => m.label);
      expect(new Set(labels).size).toBe(labels.length);
      for (const m of advice.moves) {
        expect(m.key).not.toContain("paymentSourceIds");
        const chosen = (m.args as { paymentSourceIds?: string[] } | undefined)?.paymentSourceIds;
        if (chosen) expect([...(m.payWith?.legendIds ?? [])].sort()).toEqual([...chosen].sort());
      }
    }
  });
});
