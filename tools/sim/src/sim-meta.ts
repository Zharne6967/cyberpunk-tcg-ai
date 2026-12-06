/**
 * Refresh data/meta/sim-meta.json from cyberpunk-tcg-sim.online's public meta reports (the weekly
 * snapshot of all online Standard games, the Ranked season and the tournament top cuts).
 *
 *   pnpm sim-meta
 *
 * Reads a handful of pages, one after another. The browser extension refreshes the same data by itself
 * (at most once a day); this copy is what the extension and the app start from.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchSimMeta } from "../../../packages/ai/src/external/sim-meta.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

const fetchText = async (url: string) => {
  const r = await fetch(url, { headers: { "user-agent": "cpai-meta-reader (weekly meta report reader)" } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
};

const meta = await fetchSimMeta(fetchText);
const file = join(root, "data/meta/sim-meta.json");
writeFileSync(file, JSON.stringify(meta, null, 1) + "\n");
console.log(`${meta.decks.length} decklists from ${meta.reports.length} reports → ${file}`);
for (const r of meta.reports) console.log(`  ${r.path}  ${r.decks} lists  ${r.date ?? ""}  ${r.title}`);
const top = [...meta.decks].sort((a, b) => b.weight - a.weight).slice(0, 5);
for (const d of top) console.log(`  ${d.weight.toFixed(2).padStart(6)}  ${d.name}`);
