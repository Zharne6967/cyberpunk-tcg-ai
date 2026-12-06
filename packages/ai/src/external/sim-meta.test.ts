import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildSimMeta, guessDeckFromMeta, parseReport, reportPaths } from "./sim-meta.ts";

const page = (name: string) => readFileSync(new URL(`./fixtures/sim-meta-${name}.html`, import.meta.url), "utf8");

describe("what people play on cyberpunk-tcg-sim.online (the site's meta reports)", () => {
  it("finds the reports on the meta page: newest weekly snapshots first", () => {
    const paths = reportPaths(page("index"));
    expect(paths.slice(0, 2)).toEqual(["/meta/weekly-meta-2026-w48", "/meta/weekly-meta-2026-w47"]);
    expect(paths).toContain("/meta/season-1");
    expect(paths).not.toContain("/meta/weekly");
  });

  it("reads every decklist with its play share and win rate", () => {
    const weekly = parseReport(page("weekly"), "/meta/weekly-meta-2026-w48");
    expect(weekly.decks).toHaveLength(10);
    const top = weekly.decks[0]!;
    expect(top.legends).toEqual(["alt-cunningham-soulkiller-architect", "hanako-arasaka-daughter-of-the-emperor", "jackie-welles-pour-one-out-for-me"]);
    expect(top.share).toBe(12.7);
    expect(top.winRate).toBe(53.7);
    expect(top.players).toBe(66);
    for (const d of weekly.decks) expect(Object.values(d.main).reduce((s, n) => s + n, 0)).toBe(40);
    expect(Object.values(top.sideboard).reduce((s, n) => s + n, 0)).toBe(7);
    expect(parseReport(page("season"), "/meta/season-1").decks).toHaveLength(10);
    expect(parseReport(page("tournament"), "/meta/discord-5k-celebration-tournament").decks).toHaveLength(9);
  });

  const meta = buildSimMeta([
    { path: "/meta/weekly-meta-2026-w48", html: page("weekly") },
    { path: "/meta/season-1", html: page("season") },
    { path: "/meta/discord-5k-celebration-tournament", html: page("tournament") },
  ]);

  it("guesses the rival's list from what was seen", () => {
    // Nothing seen yet: the most played list.
    expect(guessDeckFromMeta({ legends: [], cards: {} }, meta)!.from.share).toBe(12.7);
    // River Ward and Adam Smasher on the table: a list with both of them.
    const g = guessDeckFromMeta({ legends: ["river-ward-detective-on-the-hunt", "adam-smasher-ender-of-legends"], cards: { "mandibular-upgrade": 2 } }, meta)!;
    expect(g.deck.legends).toEqual(expect.arrayContaining(["river-ward-detective-on-the-hunt", "adam-smasher-ender-of-legends"]));
    expect(g.deck.main["mandibular-upgrade"]).toBeGreaterThanOrEqual(2);
    // A card no list plays is put in anyway (in place of a copy of an unseen card), the size stays.
    const odd = guessDeckFromMeta({ legends: [], cards: { "delamain-cab": 3 } }, meta)!;
    expect(odd.deck.main["delamain-cab"]).toBe(3);
    expect(Object.values(odd.deck.main).reduce((s, n) => s + n, 0)).toBe(40);
  });
});
