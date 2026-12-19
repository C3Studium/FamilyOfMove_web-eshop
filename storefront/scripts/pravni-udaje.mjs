// Výchozí hodnoty právních údajů ze `src/lib/legal/facts.ts` zapíše backendu.
//   pnpm udaje          zapíše  ·  pnpm udaje --check  jen ověří
import { readFileSync, writeFileSync } from "node:fs"
import { FACTS } from "../src/lib/legal/facts.ts"

const OUT = new URL("../../backend/assets/pravni-udaje.json", import.meta.url)
const before = readFileSync(OUT, "utf8").replace(/\r\n/g, "\n")
const data = JSON.parse(before)

const missing = Object.keys(FACTS).filter((key) => !data.facts[key])
const extra = Object.keys(data.facts).filter((key) => !(key in FACTS))
if (missing.length || extra.length) {
  console.error(`pravni-udaje.json nesedí s facts.ts — chybí: ${missing.join(", ") || "nic"}; navíc: ${extra.join(", ") || "nic"}`)
  process.exit(1)
}
for (const [key, value] of Object.entries(FACTS)) data.facts[key].default = value

const after = JSON.stringify(data, null, 1) + "\n"
if (after === before) console.log(`${Object.keys(FACTS).length} právních údajů v pořádku`)
else if (process.argv.includes("--check")) {
  console.error("Výchozí hodnoty se liší, spusťte `pnpm udaje`.")
  process.exit(1)
} else {
  writeFileSync(OUT, after)
  console.log("backend/assets/pravni-udaje.json zapsán")
}
