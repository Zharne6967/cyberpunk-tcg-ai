import { getCatalog } from "@cpai/core";
import type { MatchState, PlayerId } from "@tcg/cyberpunk-engine";
import { applyAction, legalActions, type Action } from "./actions.ts";

/**
 * Gear that does nothing: put on a Legend that stays in the Legend area. Such a Legend never fights,
 * blocks or attacks, so a Gear's power and keywords (e.g. Mandibular Upgrade's Blocker) are wasted —
 * unless the Gear's text is about Legends (e.g. Arasaka
 * Emergency Radioport: "When this Unit or Legend is spent…"). The engine allows the move (the rules
 * do); the bots' fast playout policy liked it, and so did the position score (fixed in evaluation.ts).
 */

type Def = { type?: string; keywords?: string[]; rulesText?: string };
const defOf = (s: MatchState, id: string): Def | undefined => {
  const c = s.G.cardIndex[id];
  return c ? (getCatalog().engineCatalog.get(c.definitionId) as unknown as Def | undefined) : undefined;
};

/**
 * A Legend in the Legend area. One with Go Solo might fight with the Gear one day, but only after paying its
 * Go Solo cost: tips like "Mantis Blades → Royce" on turn 1 tie up a card and an Eddie for that, so they count
 * as idle too (the player asked for no Gear on Legends unless it does something there).
 */
export function isIdleLegendHost(s: MatchState, id: string): boolean {
  const c = s.G.cardIndex[id];
  return !!c && c.zone === "legendArea";
}

/** Does this Gear do anything on a Legend (beyond the equip reminder)? */
export function gearHelpsLegend(s: MatchState, gearId: string): boolean {
  const text = (defOf(s, gearId)?.rulesText ?? "").replace(/\(Equip to[^)]*\)/i, "");
  return /legend/i.test(text);
}

/** Is this move putting a Gear on an idle Legend (played from hand, or the host chosen in an effect)? */
export function isIdleGearMove(s: MatchState, action: Action): boolean {
  const args = (action.args ?? {}) as Record<string, unknown>;
  if (action.move === "playCard" && typeof args.attachToId === "string" && typeof args.cardId === "string") {
    return defOf(s, args.cardId)?.type === "gear" && isIdleLegendHost(s, args.attachToId) && !gearHelpsLegend(s, args.cardId);
  }
  if (action.move === "resolveEffectTarget") {
    const payload = (s.G.turnMetadata.pendingChoice as { payload?: { targetPurpose?: string; boundTargets?: Record<string, string[]> } } | undefined)?.payload;
    if (payload?.targetPurpose !== "attachHost") return false;
    const gear = Object.values(payload.boundTargets ?? {}).flat()[0];
    const host = (args.targetIds as string[] | undefined)?.[0];
    return !!host && isIdleLegendHost(s, host) && !(gear && gearHelpsLegend(s, gear));
  }
  return false;
}

/**
 * Does this move end with a Gear on an idle Legend? Follows the player's own choices that come right
 * after it (e.g. River Ward's ability: which Gear, then which host — with no Unit, only River herself).
 */
export function leadsToIdleGear(s: MatchState, pid: PlayerId, action: Action): boolean {
  if (isIdleGearMove(s, action)) return true;
  if (action.move !== "activateAbility") return false;
  let cur: MatchState | null = applyAction(s, pid, action);
  for (let i = 0; cur && i < 3 && cur.G.turnMetadata.pendingChoice; i++) {
    const options = legalActions(cur, pid);
    if (!options.length) return false;
    // Every way on ends with the Gear on an idle Legend: only then is the move idle.
    if (options.every((o) => isIdleGearMove(cur!, o))) return true;
    cur = applyAction(cur, pid, options.find((o) => !isIdleGearMove(cur!, o)) ?? options[0]!);
  }
  return false;
}
