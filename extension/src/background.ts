/**
 * The coach itself, on your computer (extension service worker): rebuilds the game from the site's
 * snapshot in our rules engine and runs the same fair search as the app's Coach — on several processor
 * cores when it can (offscreen page with Web Workers), on one otherwise. Nothing about your games is sent
 * anywhere. What people play comes from the site's public meta reports, read at most once a day.
 */
import { checkDeckLegality, deckFromText, deckSize, type Deck } from "../../packages/core/src/index.ts";
import { coachAdvice, type CoachOptions, type CoachWorld } from "../../packages/ai/src/coach.ts";
import { convertSimSnapshot, type SimConversion } from "../../packages/ai/src/external/ctcg-sim.ts";

type ConvState = Extract<SimConversion, { ok: true }>["state"];
import { fetchSimMeta, type SimMeta } from "../../packages/ai/src/external/sim-meta.ts";
import bundledMeta from "../../data/meta/sim-meta.json" with { type: "json" };

declare const chrome: any;

const SITE = ["https://cyberpunk-tcg-sim.online/*", "https://*.cyberpunk-tcg-sim.online/*"];
const DAY = 24 * 60 * 60 * 1000;
/** Timings in the service worker's console (tests). */
const DEBUG = false;
/** Thinking time per decision (setting in the extension button). */
const THINK = { fast: 2000, normal: 4000, deep: 10000, max: 20000 } as const;
type Think = keyof typeof THINK;

chrome.runtime.onInstalled.addListener(async (details: { reason?: string }) => {
  chrome.storage.local.get({ enabled: null }).then((v: { enabled: boolean | null }) => {
    if (v.enabled === null) chrome.storage.local.set({ enabled: true });
  });
  // Game tabs that were already open: the coach starts in them now (no reload needed after installing or updating).
  if (details.reason !== "install" && details.reason !== "update") return;
  try {
    const tabs: { id?: number }[] = await chrome.tabs.query({ url: SITE });
    for (const t of tabs) {
      if (t.id === undefined) continue;
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["page.js"], world: "MAIN" }).catch(() => {});
      await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ["content.js"] }).catch(() => {});
    }
  } catch (err) {
    console.warn("[coach] could not start in open tabs", err);
  }
});

// ---- what people play: the site's meta reports (a stored copy newer than the bundled one wins)

const bundled = bundledMeta as unknown as SimMeta;
let refreshing: Promise<void> | null = null;

async function storedMeta(): Promise<SimMeta> {
  const { simMeta } = (await chrome.storage.local.get({ simMeta: null })) as { simMeta: SimMeta | null };
  return simMeta && Date.parse(simMeta.fetched) > Date.parse(bundled.fetched) ? simMeta : bundled;
}

/** Read the reports again when the copy is a day old (in the background; the coach goes on meanwhile). */
async function refreshMeta(force = false): Promise<void> {
  const meta = await storedMeta();
  const { metaTriedAt } = (await chrome.storage.local.get({ metaTriedAt: 0 })) as { metaTriedAt: number };
  if (!force && (Date.now() - Date.parse(meta.fetched) < DAY || Date.now() - metaTriedAt < 6 * 60 * 60 * 1000)) return;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    await chrome.storage.local.set({ metaTriedAt: Date.now() });
    try {
      const fresh = await fetchSimMeta(async (url) => {
        const r = await fetch(url, { credentials: "omit" });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      });
      await chrome.storage.local.set({ simMeta: fresh });
    } catch (err) {
      console.warn("[coach] meta reports not read", err);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// ---- your deck (pasted in the extension button)

function readDeck(text: string): { deck: Deck | null; summary: string; problems: string[] } {
  if (!text.trim()) return { deck: null, summary: "No deck pasted", problems: [] };
  const d = deckFromText(text, { id: "pasted", name: "Your deck" });
  const problems = [
    ...d.unresolved.map((u) => `Unknown card: ${u.name}`),
    ...checkDeckLegality(d)
      .filter((p) => p.severity === "error")
      .map((p) => p.message),
  ];
  const { unresolved: _u, ...deck } = d;
  const ok = deck.legends.length === 3 && deckSize(deck) >= 40;
  const side = Object.values(deck.sideboard ?? {}).reduce((s, n) => s + n, 0);
  return {
    deck: ok ? deck : null,
    summary: `${deck.name || "Your deck"}: ${deck.legends.length} Legends, ${deckSize(deck)} cards${side ? `, sideboard ${side}` : ""}`,
    problems,
  };
}

// ---- the search: several cores through the offscreen page, one core as the fallback

let offscreenReady: Promise<boolean> | null = null;
function ensureOffscreen(): Promise<boolean> {
  offscreenReady ??= (async () => {
    try {
      if (!chrome.offscreen) return false;
      if (await chrome.offscreen.hasDocument?.()) return true;
      await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: ["WORKERS"], justification: "Run the coach's search on several processor cores" });
      return true;
    } catch (err) {
      console.warn("[coach] no offscreen page, searching on one core", err);
      return false;
    }
  })();
  return offscreenReady;
}

async function search(cw: CoachWorld, opts: CoachOptions): Promise<{ advice: ReturnType<typeof coachAdvice>; cores: number }> {
  if (await ensureOffscreen()) {
    try {
      const t0 = performance.now();
      // Never wait forever: past the thinking time with a margin, the page is closed (opened again next time).
      const r = (await Promise.race([
        chrome.runtime.sendMessage({ type: "offscreen-search", cw, opts }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("no answer from the search page")), (opts.timeMs ?? 4000) + 15000)),
      ])) as { ok?: boolean; advice?: ReturnType<typeof coachAdvice>; cores?: number; ms?: { workers: number; merge: number } } | undefined;
      if (DEBUG) console.warn("[coach] offscreen", Math.round(performance.now() - t0), "ms", JSON.stringify(r?.ms));
      if (r?.ok && r.advice) return { advice: r.advice, cores: r.cores ?? 1 };
    } catch (err) {
      console.warn("[coach] offscreen search failed", err);
      offscreenReady = null;
      await chrome.offscreen?.closeDocument?.().catch(() => {});
      // One core, a short search: an answer now beats a long wait.
      return { advice: coachAdvice(cw, { ...opts, iterations: Math.max(opts.iterations, 1000), timeMs: Math.min(opts.timeMs ?? 2000, 2000) }), cores: 1 };
    }
  }
  return { advice: coachAdvice(cw, { ...opts, iterations: Math.max(opts.iterations, 1000) }), cores: 1 };
}

export interface Highlight {
  cards: { id: string; role: "main" | "target" | "pay" }[];
  dice: { label: string; value: number | null; mine: boolean }[];
  /** Ready Eddies to spend (any of them: Eddies are alike). */
  eddies?: number;
}

/** The site's ids of the cards a move names (engine ids → site ids), and its dice by type, value and side. */
function highlightOf(m: { args?: Record<string, unknown>; payWith?: { eddies: number; legendIds: string[] } } | undefined, simIdOf: Map<string, string>, s: ConvState, viewer: string): Highlight {
  const out: Highlight = { cards: [], dice: [] };
  // How to pay: the Legends to spend, and how many Eddies.
  for (const id of m?.payWith?.legendIds ?? []) {
    const sim = simIdOf.get(id);
    if (sim) out.cards.push({ id: sim, role: "pay" });
  }
  if (m?.payWith?.eddies) out.eddies = m.payWith.eddies;
  for (const [k, v] of Object.entries(m?.args ?? {})) {
    if (k === "paymentSourceIds") continue;
    for (const x of ([] as unknown[]).concat(v)) {
      if (typeof x !== "string") continue;
      const sim = simIdOf.get(x);
      if (sim) out.cards.push({ id: sim, role: /target|attach|host|defender/i.test(k) ? "target" : "main" });
      const die = s.G.gigDice[x];
      if (die) out.dice.push({ label: String(die.dieType).toLowerCase(), value: die.location === "gigArea" ? die.faceValue : null, mine: (die.ownerId as string) === viewer });
    }
  }
  return out;
}

let n = 0;
async function advise(msg: { snapshot?: unknown; previous?: unknown[] }) {
  const { myDeck, think } = (await chrome.storage.local.get({ myDeck: null, think: "normal" })) as { myDeck: Deck | null; think: Think };
  const meta = await storedMeta();
  void refreshMeta();
  const t0 = performance.now();
  // A choice with one button only (PASS when you cannot block, the last Gig to steal): that button. Other
  // one-button steps (a DONE after picking cards on the board) still go through the coach.
  const snap = msg.snapshot as { self?: { playerId?: string }; controls?: { pending?: { type?: string; actorId?: string; options?: string[] } | null } } | undefined;
  const p = snap?.controls?.pending;
  const onlyButton = p && p.actorId === snap?.self?.playerId && p.options?.length === 1 ? p.options[0]! : null;
  const oneButton = () => ({ ok: true, advice: { stateID: 0, moves: [{ key: "site", move: "siteOption", label: onlyButton!, visits: 0, winRate: null }], plan: [], why: [], whyVs: null, iterations: 0, ms: 0 }, notes: [], cores: 0, took: { read: Math.round(performance.now() - t0), search: 0 }, highlight: { cards: [], dice: [] } });
  if (onlyButton && /steal|defense|attack_target/i.test(p?.type ?? "")) return oneButton();
  const r = convertSimSnapshot(msg.snapshot as never, "ext", (msg.previous ?? []) as never, undefined, { mine: myDeck, meta });
  if (!r.ok) return onlyButton ? oneButton() : { ok: false, reason: r.reason };
  const t1 = performance.now();
  const timeMs = THINK[think] ?? THINK.normal;
  const cw: CoachWorld = { stateID: 0, viewer: r.viewer as string, world: r.state, remembered: [] };
  const { advice, cores } = await search(cw, { iterations: 500_000, timeMs, seed: `ext-${++n}`, ...(r.only ? { only: r.only } : {}) });
  // What to light up on the board for the best move: its cards (the one you act with, its targets) and dice.
  const highlight = highlightOf(advice.moves[0], r.simIdOf, r.state, r.viewer as string);
  // Where the time went (shown in the box details): reading the table, searching.
  const took = { read: Math.round(t1 - t0), search: Math.round(performance.now() - t1) };
  if (DEBUG) console.warn("[coach] advise", JSON.stringify(took));
  return { ok: true, advice, notes: r.notes ?? [], cores, took, highlight };
}

chrome.runtime.onMessage.addListener((msg: { type?: string; snapshot?: unknown; previous?: unknown[]; text?: string }, _sender: unknown, sendResponse: (r: unknown) => void) => {
  switch (msg?.type) {
    case "ping":
      sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
      return;
    case "advise":
      advise(msg)
        .then(sendResponse)
        .catch((err) => {
          console.error("[coach]", err);
          sendResponse({ ok: false, reason: "The coach could not read this position" });
        });
      return true;
    case "setDeck": {
      const r = readDeck(msg.text ?? "");
      chrome.storage.local.set({ deckText: msg.text ?? "", myDeck: r.deck }).then(() => sendResponse({ summary: r.summary, problems: r.problems, ok: !!r.deck }));
      return true;
    }
    case "metaInfo":
      storedMeta().then((m) => {
        const weekly = m.reports.find((x) => x.kind === "weekly");
        sendResponse({ decks: m.decks.length, fetched: m.fetched, weekly: weekly?.title ?? null });
      });
      return true;
    case "refreshMeta":
      refreshMeta(true).then(() => sendResponse({ ok: true }));
      return true;
  }
});
