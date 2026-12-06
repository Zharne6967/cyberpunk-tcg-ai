/**
 * Check the tips a player reported as bad in the extension (box details → "Report a bad tip", then
 * Download in the extension button): each position is rebuilt the way the extension rebuilt it and
 * searched again much longer, so a wrong tip shows whether the position was read wrong (rules / reading)
 * or the search was too short.
 *
 *   pnpm review-tips --file coach-bad-tips-2026-12-06.json [--iterations 20000]
 */
import { readFileSync } from "node:fs";
import { coachAdvice } from "../../../packages/ai/src/coach.ts";
import { convertSimSnapshot } from "../../../packages/ai/src/external/ctcg-sim.ts";
import { getEffectivePowerFromCatalog, type MatchState } from "@tcg/cyberpunk-engine";
import { getCatalog } from "@cpai/core";

/** The rebuilt table, as the coach saw it (the viewer's hand; the rival's hand only as a count). */
function describeState(s: MatchState, viewer: string): string {
  const cat = getCatalog().engineCatalog;
  const name = (id: string) => cat.get(s.G.cardIndex[id]!.definitionId)?.name ?? id;
  const lines: string[] = [`turn ${s.G.turnMetadata.turnNumber}, ${s.G.gamePhase}, active ${s.G.turnMetadata.activePlayerId}`];
  for (const [pid, p] of Object.entries(s.G.players)) {
    const z = p.zones as unknown as Record<string, string[]>;
    const field = z.field!.filter((id) => !s.G.cardIndex[id]!.meta.attachedToId).map((id) => {
      const m = s.G.cardIndex[id]!.meta;
      const gear = m.attachedGearIds.map((g) => name(g as string));
      return `${name(id)} ${getEffectivePowerFromCatalog(s, id, cat)}${m.spent ? " spent" : ""}${m.hasLag ? " lag" : ""}${gear.length ? ` [${gear.join(", ")}]` : ""}`;
    });
    const gigs = p.gigArea.map((d) => `${s.G.gigDice[d as string]!.dieType}:${s.G.gigDice[d as string]!.faceValue}`);
    lines.push(`${pid}${pid === viewer ? " (you)" : ""}: Eddies ${p.eddies}, Gigs ${gigs.join(" ") || "-"}, hand ${pid === viewer ? z.hand!.map(name).join(", ") : z.hand!.length}`);
    lines.push(`   field: ${field.join("; ") || "-"}`);
  }
  return lines.join("\n");
}

const args: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!;
  if (a.startsWith("--")) args[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1]!.startsWith("--") ? process.argv[++i]! : "true";
}
if (!args.file) throw new Error("--file <coach-bad-tips.json>");
type Report = { at: string; version: string; snapshot: never; previous?: never[]; advice: { moves: { label: string; winRate: number | null }[]; iterations: number }; notes?: string[] };
const reports = JSON.parse(readFileSync(args.file, "utf8")) as Report[];
const iterations = Number(args.iterations ?? 20000);
reports.forEach((r, i) => {
  console.log(`\n#${i + 1}  ${r.at}  (extension ${r.version})`);
  console.log(`  the tip: ${r.advice.moves.map((m) => `${m.label} ${m.winRate === null ? "" : Math.round(m.winRate * 100) + "%"}`).join(" | ")}  (${r.advice.iterations} simulations)`);
  for (const n of r.notes ?? []) console.log(`  note: ${n}`);
  const conv = convertSimSnapshot(r.snapshot, `review-${i}`, r.previous ?? []);
  if (!conv.ok) return console.log(`  not rebuilt: ${conv.reason}`);
  console.log(describeState(conv.state, conv.viewer as string).replace(/^/gm, "  | "));
  const deep = coachAdvice({ stateID: 0, viewer: conv.viewer as string, world: conv.state, remembered: [] }, { iterations, timeMs: 600_000, seed: `review-${i}`, ...(conv.only ? { only: conv.only } : {}) });
  console.log(`  longer search: ${deep.moves.map((m) => `${m.label} ${m.winRate === null ? "" : Math.round(m.winRate * 100) + "%"}`).join(" | ")}  (${deep.iterations} simulations)`);
  if (deep.plan.length) console.log(`  plan: ${deep.plan.join(" → ")}`);
});
