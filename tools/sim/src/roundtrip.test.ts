import { describe, expect, it } from "vitest";
import { metaPool, roundtrip } from "./roundtrip-lib.ts";

describe("the extension reads the table right (positions written as the site shows them, read back)", () => {
  it("finds the same moves, powers, Gigs, Eddies and hands", () => {
    const { positions, problems } = roundtrip(metaPool(), 4);
    expect(positions).toBeGreaterThan(40);
    expect([...problems].map(([k, v]) => `${v.n}× ${k}: ${v.example}`)).toEqual([]);
  }, 180_000);
});
