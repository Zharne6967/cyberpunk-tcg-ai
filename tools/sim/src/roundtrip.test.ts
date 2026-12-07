import { describe, expect, it } from "vitest";
import { choiceRoundtrip, metaPool, roundtrip } from "./roundtrip-lib.ts";

describe("the extension reads the table right (positions written as the site shows them, read back)", () => {
  it("finds the same moves, powers, Gigs, Eddies and hands", () => {
    const { positions, problems } = roundtrip(metaPool(), 4);
    expect(positions).toBeGreaterThan(40);
    expect([...problems].map(([k, v]) => `${v.n}× ${k}: ${v.example}`)).toEqual([]);
  }, 180_000);

  it("reaches the same choice with the same options, in your turn and in the rival’s", () => {
    const { choices, rivalTurn, problems } = choiceRoundtrip(metaPool(), 8);
    const wrong = [...problems.values()].reduce((n, v) => n + v.n, 0);
    expect(choices).toBeGreaterThan(40);
    expect(rivalTurn).toBeGreaterThan(0);
    // 2026-12-07, 60 games: 9 of 1372 differ (River deck: 7 of 1127) — hidden cards in the rival’s hand, long chains of "when spent" steps.
    expect(wrong / choices).toBeLessThan(0.05);
  }, 300_000);
});
