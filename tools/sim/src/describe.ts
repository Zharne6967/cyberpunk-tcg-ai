/** The table as one player sees it, in a few lines (tools: review-tips, audit-coach). */
import { getEffectivePowerFromCatalog, type MatchState } from "@tcg/cyberpunk-engine";
import { getCatalog } from "@cpai/core";

/** The rebuilt table, as the coach saw it (the viewer's hand; the rival's hand only as a count). */
export function describeState(s: MatchState, viewer: string): string {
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

