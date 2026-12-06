/** The extension button: switch the coach on or off, see whether it works on this page. */
declare const chrome: any;

const box = document.getElementById("on") as HTMLInputElement;
const status = document.getElementById("status") as HTMLParagraphElement;
const engine = document.getElementById("engine") as HTMLParagraphElement;
const version = document.getElementById("version") as HTMLSpanElement;
version.textContent = chrome.runtime.getManifest().version;
chrome.storage.local.get({ enabled: true }).then((v: { enabled: boolean }) => (box.checked = v.enabled !== false));
box.addEventListener("change", () => chrome.storage.local.set({ enabled: box.checked }));
const details = document.getElementById("details") as HTMLInputElement;
chrome.storage.local.get({ details: false }).then((v: { details: boolean }) => (details.checked = v.details === true));
details.addEventListener("change", () => chrome.storage.local.set({ details: details.checked }));
document.getElementById("reset")!.addEventListener("click", () => chrome.storage.local.set({ pos: { x: 12, y: 12 } }));

chrome.runtime
  .sendMessage({ type: "ping" })
  .then((r: { ok?: boolean } | undefined) => (engine.textContent = r?.ok ? "Coach engine: ready" : "Coach engine: not answering. Reload the extension."))
  .catch(() => (engine.textContent = "Coach engine: not answering. Reload the extension."));

chrome.tabs
  .query({ active: true, currentWindow: true })
  .then(async (tabs: { id?: number }[]) => {
    const id = tabs[0]?.id;
    if (id === undefined) throw new Error("no tab");
    const r = (await chrome.tabs.sendMessage(id, { type: "status" })) as { text?: string; mode?: string | null } | undefined;
    status.textContent = r?.text ? `This page: ${r.text}${r.mode ? ` (${r.mode})` : ""}` : "This page: no answer";
  })
  .catch(() => (status.textContent = "This page: open cyberpunk-tcg-sim.online (after installing or updating the coach, reload the page with F5)"));

// Thinking time.
const think = document.getElementById("think") as HTMLSelectElement;
chrome.storage.local.get({ think: "normal" }).then((v: { think: string }) => (think.value = v.think));
think.addEventListener("change", () => chrome.storage.local.set({ think: think.value }));

// Your deck: read by the background script (it has the card list).
const deck = document.getElementById("deck") as HTMLTextAreaElement;
const deckStatus = document.getElementById("deckStatus") as HTMLParagraphElement;
const showDeck = (r: { summary?: string; problems?: string[]; ok?: boolean } | undefined) => {
  deckStatus.className = r?.ok ? "state ok" : "state bad";
  deckStatus.textContent = r ? [r.summary, ...(r.problems ?? []).slice(0, 4)].filter(Boolean).join(" · ") : "";
};
chrome.storage.local.get({ deckText: "" }).then((v: { deckText: string }) => {
  deck.value = v.deckText;
  if (v.deckText) chrome.runtime.sendMessage({ type: "setDeck", text: v.deckText }).then(showDeck);
  else deckStatus.textContent = "No deck pasted";
});
document.getElementById("saveDeck")!.addEventListener("click", () => chrome.runtime.sendMessage({ type: "setDeck", text: deck.value }).then(showDeck));
document.getElementById("clearDeck")!.addEventListener("click", () => {
  deck.value = "";
  chrome.runtime.sendMessage({ type: "setDeck", text: "" }).then(showDeck);
});

// What people play: the site's meta reports the coach uses for hidden lists.
const metaLine = document.getElementById("meta") as HTMLParagraphElement;
const showMeta = () =>
  chrome.runtime.sendMessage({ type: "metaInfo" }).then((r: { decks: number; fetched: string; weekly: string | null } | undefined) => {
    if (!r) return;
    const when = new Date(r.fetched).toLocaleDateString();
    metaLine.textContent = `${r.decks} decklists from the site's meta reports${r.weekly ? ` (${r.weekly.replace(/^Cyberpunk TCG Meta This Week: /, "")})` : ""}, read ${when}. Refreshed by itself once a day.`;
  });
showMeta();
document.getElementById("refreshMeta")!.addEventListener("click", () => {
  metaLine.textContent = "Reading…";
  chrome.runtime.sendMessage({ type: "refreshMeta" }).then(showMeta);
});

// Tips reported as bad (box details → "Report a bad tip"): saved on this computer, downloaded as one file to send.
const reportsLine = document.getElementById("reports") as HTMLParagraphElement;
const showReports = () =>
  chrome.storage.local.get({ reports: [] }).then((v: { reports: unknown[] }) => {
    reportsLine.textContent = v.reports.length ? `${v.reports.length} saved. Download the file and send it to have them checked.` : "None saved. In the box details: Report a bad tip.";
  });
showReports();
document.getElementById("downloadReports")!.addEventListener("click", () =>
  chrome.storage.local.get({ reports: [] }).then((v: { reports: unknown[] }) => {
    if (!v.reports.length) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(v.reports, null, 1)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `coach-bad-tips-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }),
);
document.getElementById("clearReports")!.addEventListener("click", () => chrome.storage.local.set({ reports: [] }).then(showReports));
