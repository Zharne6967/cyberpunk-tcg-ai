/**
 * What people play on cyberpunk-tcg-sim.online, from the site's own public meta reports
 * (https://cyberpunk-tcg-sim.online/meta): the weekly snapshot (the ten most played Legend trios of all
 * finished online Standard games, with their most common list, play share and win rate), the Ranked
 * season reports and the tournament top cuts. Every list is in the report as a deck builder link
 * (`/deck-builder/?deck=cb-river-ward-detective-on-the-hunt:1,…`), so nothing is guessed from text.
 *
 * Used where a game hides a deck list: the coach plays against the list the rival most likely has.
 * The extension refreshes it from the site itself (a few pages, at most once a day); `pnpm sim-meta`
 * refreshes the copy in data/meta/sim-meta.json. No engine imports here (the extension's background
 * script parses the pages with it).
 */
import { getCatalog, type Deck } from "@cpai/core";

export interface SimMetaDeck {
  /** The report's name for it, e.g. "Adam Smasher / River Ward / Viktor Vektor (Week 48 #2)". */
  name: string;
  legends: string[];
  main: Record<string, number>;
  sideboard: Record<string, number>;
  /** Report it comes from (path) and its kind. */
  source: string;
  kind: "weekly" | "season" | "tournament";
  /** Share of all decks in that week's games (weekly reports), %. */
  share?: number;
  /** The report's weighted win rate, %. */
  winRate?: number;
  /** How many players the list stands for ("Most common list · 66 players"). */
  players?: number;
  /** How likely a rival plays this list, before seeing any of its cards (relative). */
  weight: number;
}

export interface SimMeta {
  source: string;
  /** When the pages were read (ISO). */
  fetched: string;
  reports: { path: string; kind: SimMetaDeck["kind"]; title: string; date: string | null; decks: number }[];
  decks: SimMetaDeck[];
}

const SITE = "https://cyberpunk-tcg-sim.online";

const decodeHtml = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&#0?39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

/** `cb-river-ward-detective-on-the-hunt:1,cb-mantis-blades:3` → slug counts (unknown cards dropped). */
function parseCards(list: string): { cards: Record<string, number>; unknown: string[] } {
  const c = getCatalog();
  const cards: Record<string, number> = {};
  const unknown: string[] = [];
  for (const part of list.split(",")) {
    const m = /^(?:cb-)?([a-z0-9-]+):(\d+)$/i.exec(part.trim());
    if (!m) continue;
    const slug = m[1]!.toLowerCase();
    const def = c.bySlug(slug) ?? c.cards.find((x) => x.slug.replace(/[^a-z0-9]/g, "") === slug.replace(/[^a-z0-9]/g, ""));
    if (!def) {
      unknown.push(slug);
      continue;
    }
    cards[def.slug] = (cards[def.slug] ?? 0) + Number(m[2]);
  }
  return { cards, unknown };
}

export function reportKind(path: string): SimMetaDeck["kind"] {
  return /\/weekly-meta-/.test(path) ? "weekly" : /\/season-/.test(path) ? "season" : "tournament";
}

/** Every decklist of one report page, with the numbers the report gives next to it. */
export function parseReport(html: string, path: string): { title: string; date: string | null; decks: SimMetaDeck[] } {
  const c = getCatalog();
  const kind = reportKind(path);
  const title = decodeHtml(/<title>([^<]*)<\/title>/.exec(html)?.[1]?.trim() ?? path);
  const date = /"datePublished":"([^"]+)"/.exec(html)?.[1] ?? null;
  const decks: SimMetaDeck[] = [];
  const re = /href="\/deck-builder\/\?([^"]+)"/g;
  let last = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const before = html.slice(last, m.index);
    last = m.index + m[0].length;
    const query = new URLSearchParams(decodeHtml(m[1]!));
    const deck = query.get("deck");
    if (!deck) continue;
    const { cards } = parseCards(deck);
    const legends: string[] = [];
    const main: Record<string, number> = {};
    for (const [slug, n] of Object.entries(cards)) {
      if (c.bySlug(slug)?.type === "legend") legends.push(slug);
      else main[slug] = n;
    }
    if (legends.length !== 3 || Object.values(main).reduce((s, n) => s + n, 0) < 40) continue;
    const sideboard = parseCards(query.get("sideboard") ?? "").cards;
    // The link's own name is cut short on the site: the trio from the Legends.
    const name = legends
      .map((l) => c.bySlug(l)!.displayName)
      .sort()
      .join(" / ");
    const row = [...before.matchAll(/aria-label="#\d+ [^"]*?: ([\d.]+)% of decks, weighted win rate ([\d.]+)%/g)].pop();
    const players = [...before.matchAll(/(?:Most common list · |Shared core of )(\d+) players/g)].pop();
    const d: SimMetaDeck = { name, legends: legends.sort(), main, sideboard, source: path, kind, weight: 0 };
    if (row) {
      d.share = Number(row[1]);
      d.winRate = Number(row[2]);
    }
    if (players) d.players = Number(players[1]);
    decks.push(d);
  }
  return { title, date, decks };
}

/** The report pages linked from the meta index: the newest weekly snapshots first, then the rest. */
export function reportPaths(indexHtml: string, maxWeekly = 2, maxOther = 4): string[] {
  const paths = [...new Set([...indexHtml.matchAll(/href="(\/meta\/[a-z0-9-]+)"/g)].map((m) => m[1]!))].filter((p) => p !== "/meta/weekly");
  const weekly = paths.filter((p) => reportKind(p) === "weekly").sort().reverse().slice(0, maxWeekly);
  const other = paths.filter((p) => reportKind(p) !== "weekly").slice(0, maxOther);
  return [...weekly, ...other];
}

/**
 * Put the reports together: each list gets a weight = how likely a rival plays it. The newest weekly
 * snapshot counts in full (its play share), older ones less; season and tournament lists are small
 * extras (a share of a few tenths of a per cent each), so rarer trios still have a list.
 */
export function buildSimMeta(reports: { path: string; html: string }[], fetched = new Date().toISOString()): SimMeta {
  const parsed = reports.map((r) => ({ path: r.path, kind: reportKind(r.path), ...parseReport(r.html, r.path) }));
  const weeklyOrder = parsed
    .filter((r) => r.kind === "weekly")
    .map((r) => r.path)
    .sort()
    .reverse();
  const decks: SimMetaDeck[] = [];
  for (const r of parsed)
    for (const d of r.decks) {
      const age = weeklyOrder.indexOf(r.path);
      d.weight =
        d.kind === "weekly" ? (d.share ?? 1) * (age <= 0 ? 1 : 0.5 ** age) : d.kind === "season" ? 0.6 : 0.3;
      decks.push(d);
    }
  return {
    source: `${SITE}/meta`,
    fetched,
    reports: parsed.map((r) => ({ path: r.path, kind: r.kind, title: r.title, date: r.date, decks: r.decks.length })),
    decks,
  };
}

/** Read the reports from the site (a handful of pages, one after another). */
export async function fetchSimMeta(fetchText: (url: string) => Promise<string>, pause = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<SimMeta> {
  const index = await fetchText(`${SITE}/meta`);
  const reports: { path: string; html: string }[] = [];
  for (const path of reportPaths(index)) {
    await pause(800);
    reports.push({ path, html: await fetchText(`${SITE}${path}`) });
  }
  const meta = buildSimMeta(reports);
  if (!meta.decks.length) throw new Error("No decklists found in the meta reports");
  return meta;
}

// ---- which list does this player most likely have?

/** Cards seen of one player so far: Legends by slug, other cards by slug with how many copies were seen at once. */
export interface SeenCards {
  legends: string[];
  cards: Record<string, number>;
}

/**
 * The likeliest list for what was seen: every list is scored by how well it explains the seen Legends
 * and cards, plus its play share; the best one is then made to hold everything seen (a seen Legend
 * replaces one that was not seen, a seen card replaces copies of cards that were not seen). With nothing
 * seen yet it is the most played list. fit: the share of what was seen that the chosen list already had.
 */
export function guessDeckFromMeta(seen: SeenCards, meta: SimMeta, id = "guess"): { deck: Deck; from: SimMetaDeck; fit: number } | null {
  if (!meta.decks.length) return null;
  const seenCards = Object.entries(seen.cards).filter(([, n]) => n > 0);
  const seenTotal = seenCards.reduce((s, [, n]) => s + n, 0);
  let best: { d: SimMetaDeck; score: number; fit: number } | null = null;
  for (const d of meta.decks) {
    const legendHits = seen.legends.filter((l) => d.legends.includes(l)).length;
    const legendMiss = seen.legends.length - legendHits;
    const cardHits = seenCards.reduce((s, [slug, n]) => s + Math.min(n, d.main[slug] ?? 0), 0);
    const fit = (legendHits + cardHits) / Math.max(1, seen.legends.length + seenTotal);
    // A seen Legend the list does not have says much more than a card (many lists share cards).
    const score = Math.log(Math.max(0.05, d.weight)) + 4 * legendHits - 6 * legendMiss + 1.5 * cardHits - 1.5 * (seenTotal - cardHits);
    if (!best || score > best.score) best = { d, score, fit };
  }
  if (!best) return null;
  const deck = fitToSeen({ id, name: best.d.name, legends: [...best.d.legends], main: { ...best.d.main } }, seen);
  return { deck, from: best.d, fit: best.fit };
}

/**
 * The list made to hold everything seen of that player: a seen Legend replaces one that was not seen,
 * a seen card (up to 3 copies) takes the place of a copy of the most numerous card that was not seen.
 */
export function fitToSeen(deck: Deck, seen: SeenCards): Deck {
  const legends = [...deck.legends];
  for (const l of seen.legends) {
    if (legends.includes(l)) continue;
    const i = legends.findIndex((x) => !seen.legends.includes(x));
    if (i >= 0) legends[i] = l;
  }
  const main = { ...deck.main };
  for (const [slug, n] of Object.entries(seen.cards)) {
    while ((main[slug] ?? 0) < Math.min(3, n)) {
      const donor = Object.entries(main)
        .filter(([s, k]) => !seen.cards[s] && k > 0)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
      if (!donor) {
        main[slug] = (main[slug] ?? 0) + 1;
        continue;
      }
      main[donor[0]] = donor[1] - 1;
      if (!main[donor[0]]) delete main[donor[0]];
      main[slug] = (main[slug] ?? 0) + 1;
    }
  }
  return { ...deck, legends, main };
}
