import { legendCanPayEddie, type MatchState, type PlayerId } from "@tcg/cyberpunk-engine";
import { applyAction, type Action } from "./actions.ts";

const PAYING = new Set(["playCard", "callLegend", "goSolo", "activateAbility"]);

/** The Legends the engine's own payment spends for a move (Eddies first, then Legends in order). */
export function legendsSpentBy(s: MatchState, pid: PlayerId, a: Action): string[] | null {
  const after = applyAction(s, pid, a);
  if (!after) return null;
  const args = JSON.stringify(a.args ?? {});
  return (s.G.players[pid as string]!.zones.legendArea as string[]).filter((id) => {
    const was = s.G.cardIndex[id];
    const is = after.G.cardIndex[id];
    // The Legend the move calls or uses for its own ability is not a payment.
    if (args.includes(`"${id}"`) && a.move !== "playCard") return false;
    return !!was && !was.meta.spent && !!is?.meta.spent && is.zone === "legendArea";
  });
}

function combos<T>(xs: T[], k: number): T[][] {
  if (k === 0) return [[]];
  if (xs.length < k) return [];
  const [h, ...t] = xs;
  return [...combos(t, k - 1).map((c) => [h!, ...c]), ...combos(t, k)];
}

/**
 * The same move paid with other Legends. The engine pays Eddies first and then Legends in order, which can
 * spend the very Legend you call next (it would stay spent) or one you need ready on the rival's turn. When
 * a move spends Legends and others could pay instead, each other choice is its own move (paymentSourceIds:
 * the chosen Legends; the rest is paid from Eddies), so the search compares them. The site asks the player
 * which Eddies and Legends to spend, and the coach's highlight shows them.
 */
export function paymentVariants(s: MatchState, pid: PlayerId, a: Action): Action[] {
  if (!PAYING.has(a.move) || (a.args && "paymentSourceIds" in a.args)) return [];
  const used = legendsSpentBy(s, pid, a);
  if (!used?.length) return [];
  const args = JSON.stringify(a.args ?? {});
  const payable = (s.G.players[pid as string]!.zones.legendArea as string[]).filter((id) => {
    const card = s.G.cardIndex[id];
    return !!card && legendCanPayEddie(card) && !(args.includes(`"${id}"`) && a.move !== "playCard");
  });
  if (payable.length <= used.length) return [];
  const same = [...used].sort().join(",");
  const out: Action[] = [];
  for (const pick of combos(payable, used.length)) {
    if ([...pick].sort().join(",") === same) continue;
    const v: Action = { ...a, args: { ...(a.args ?? {}), paymentSourceIds: pick } };
    if (applyAction(s, pid, v)) out.push(v);
  }
  return out;
}

/** A move's arguments without its chosen payment (the site's actions do not name one). */
export function withoutPayment(args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!args || !("paymentSourceIds" in args)) return args;
  const { paymentSourceIds: _, ...rest } = args;
  return Object.keys(rest).length ? rest : undefined;
}
