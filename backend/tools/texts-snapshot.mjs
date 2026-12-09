// Výchozí texty obchodu a právní údaje pro Rust — jediný zdroj pravdy zůstává v TS.
//
//   node backend-rs/tools/texts-snapshot.mjs           # zapíše backend-rs/assets/vychozi-texty.json
//   node backend-rs/tools/texts-snapshot.mjs --check   # jen ověří, že snímek sedí se zdrojem (kód 1 = zastaralý)
//
// Čte `backend/src/lib/shop-texty.ts` (`SHOP_TEXT_KEYS`, `SHOP_TEXT_DEFAULTS`) a
// `backend/src/lib/legal-facts.ts` (`LEGAL_FACT_KEYS`, `LEGAL_FACT_DEFAULTS`) — oba soubory
// jsou bez importů, Node 22.6+ je načte přímo (odstranění typů). Rust snímek vkládá
// `include_str!` (`src/store/texty.rs`), takže texty se v Rustu nikde nepřepisují.
// Pořadí klíčů = pořadí objektu výchozích hodnot (tak je vrací i Medusa).

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "..")
const lib = path.resolve(root, "../backend/src/lib")
const out = path.join(root, "assets/vychozi-texty.json")

const texty = await import(pathToFileURL(path.join(lib, "shop-texty.ts")).href)
const pravni = await import(pathToFileURL(path.join(lib, "legal-facts.ts")).href)

const snapshot = {
  _zdroj: "backend/src/lib/shop-texty.ts + legal-facts.ts — needitovat, obnovit: node backend-rs/tools/texts-snapshot.mjs",
  shop_text_keys: [...texty.SHOP_TEXT_KEYS],
  shop_text_defaults: Object.entries(texty.SHOP_TEXT_DEFAULTS),
  // Kontrola zápisu (`shopTextProblem`): nejvyšší délka, název pole, povinné značky.
  shop_text_meta: Object.entries(texty.SHOP_TEXT_META).map(([key, meta]) => [key, meta.maxLength, meta.label, (meta.znacky ?? []).filter((z) => z.povinna).map((z) => [z.znacka, z.popis])]),
  legal_fact_keys: [...pravni.LEGAL_FACT_KEYS],
  legal_fact_defaults: Object.entries(pravni.LEGAL_FACT_DEFAULTS),
}
const text = JSON.stringify(snapshot, null, 1) + "\n"

if (process.argv.includes("--check")) {
  const current = fs.existsSync(out) ? fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") : ""
  if (current !== text) {
    console.error(`${path.relative(process.cwd(), out)} je zastaralý — pusť node backend-rs/tools/texts-snapshot.mjs`)
    process.exit(1)
  }
  console.log("výchozí texty sedí se zdrojem")
} else {
  fs.writeFileSync(out, text)
  console.log(`${path.relative(process.cwd(), out)}: ${snapshot.shop_text_defaults.length} textů, ${snapshot.legal_fact_defaults.length} právních údajů`)
}
