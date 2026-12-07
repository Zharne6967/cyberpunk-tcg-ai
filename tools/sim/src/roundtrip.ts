/**
 * Does the extension read the table right? See roundtrip-lib.ts.
 *
 *   pnpm roundtrip --games 60 [--deck docs/ratings/johnny-royce-river.txt] [--dump first-difference.json]
 */
import { readFileSync } from "node:fs";
import { deckFromText } from "@cpai/core";
import { choiceRoundtrip, metaPool, roundtrip } from "./roundtrip-lib.ts";

const args: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!;
  if (a.startsWith("--")) args[a.slice(2)] = process.argv[i + 1] && !process.argv[i + 1]!.startsWith("--") ? process.argv[++i]! : "true";
}
const mine = args.deck ? deckFromText(readFileSync(args.deck, "utf8"), { id: "yours" }) : null;
const games = Number(args.games ?? 40);
const { positions, problems } = roundtrip(mine ? [mine, ...metaPool()] : metaPool(), games, args.dump);
console.log(`${games} games, ${positions} positions read back.`);
const rows = [...problems].sort((a, b) => b[1].n - a[1].n);
if (!rows.length) console.log("No differences.");
for (const [k, v] of rows.slice(0, Number(args.examples ?? 30))) console.log(`${String(v.n).padStart(5)}  ${k}
       e.g. ${v.example.slice(0, 300)}`);
const ch = choiceRoundtrip(mine ? [mine, ...metaPool()] : metaPool(), games, args["dump-choices"]);
console.log(`
Choices: ${ch.choices} read back (${ch.rivalTurn} of them in the rival’s turn).`);
const crow = [...ch.problems].sort((a, b) => b[1].n - a[1].n);
if (!crow.length) console.log("No differences.");
for (const [k, v] of crow.slice(0, 30)) console.log(`${String(v.n).padStart(5)}  ${k}
       e.g. ${v.example.slice(0, 300)}`);
