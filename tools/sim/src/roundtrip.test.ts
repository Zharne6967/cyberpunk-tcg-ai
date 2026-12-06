import { describe, expect, it } from "vitest";
import { choiceRoundtrip, metaPool, roundtrip } from "./roundtrip-lib.ts";

describe("the extension reads the table right (positions written as the site shows them, read back)", () => {
  it("finds the same moves, powers, Gigs, Eddies and hands", () => {
    const { positions, problems } = roundtrip(metaPool(), 4);
    expect(positions).toBeGreaterThan(40);
    expect([...problems].map(([k, v]) => `${v.n}× ${k}: ${v.example}`)).toEqual([]);
  }, 180_000);

  it("reaches the same choice with the same options for most choices from your own moves", () => {
    const { choices, problems } = choiceRoundtrip(metaPool(), 8);
    const wrong = [...problems.values()].reduce((n, v) => n + v.n, 0);
    expect(choices).toBeGreaterThan(40);
    // 2026-12-07: 56 of 730 still differ (hidden information such as a looked-at face-down Legend, Gig pairs).
    expect(wrong / choices).toBeLessThan(0.15);
  }, 300_000);
});
