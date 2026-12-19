/**
 * Pojmenuje šablonu podle nového obchodu.
 *
 *   1. upravte shop.config.json v kořeni
 *   2. node scripts/setup.mjs            # nasucho — vypíše, kolik míst změní
 *   3. node scripts/setup.mjs --write    # zapíše
 *
 * Nahrazuje jen zástupné hodnoty šablony (klíče v `from`), takže druhé
 * spuštění už nic nezmění. Po zápisu si změny projděte přes `git diff`.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const WRITE = process.argv.includes("--write")
const config = JSON.parse(fs.readFileSync(path.join(ROOT, "shop.config.json"), "utf8"))

const required = ["name", "domain", "email", "phone", "owner", "address", "ico"]
const missing = required.filter((key) => !String(config[key] ?? "").trim())
if (missing.length) {
  console.error(`V shop.config.json chybí: ${missing.join(", ")}`)
  process.exit(1)
}

/* Pořadí je důležité: delší hodnoty dřív než ty, které obsahují. */
const pairs = [
  ["info@eshop.example", config.email],
  ["eshop.example", config.domain],
  ["Demo Shop", config.name],
  ["DEMO SHOP", config.name.toUpperCase()],
  ['Demo <em>Shop</em>', config.name],
  ["Alex Novak", config.owner],
  ["ALEX NOVAK", config.owner.toUpperCase()],
  ["Ulice 1, 100 00 Praha", config.address],
  /* Adresa na řádky (zásilky, vrácení zboží): „ulice\\nPSČ město" v kódu. */
  ["Ulice 1\\n100 00 Praha", config.address.replace(/,\s*/, "\\n")],
  ["+420 000 000 000", config.phone],
  ['User-Agent": "Eshop/1.0', `User-Agent": "${config.name.normalize("NFD").replace(/[^A-Za-z0-9]/g, "")}/1.0`],
]
/* IČO se mění jen tam, kde je to opravdu IČO prodávajícího — ne v testech. */
const icoFiles = new Set([
  "medusa-backend/src/lib/legal-facts.ts",
  "medusa-backend/src/lib/legal/legal-manifest.json",
  "medusa-backend/src/modules/resend/emails/newsletter-blocks.tsx",
  "storefront/src/lib/legal/facts.ts",
  "storefront/src/lib/data/merchant.ts",
  "storefront/src/lib/email/shared/legal-manifest.json",
  "backend/assets/legal-manifest.json",
  "backend/assets/pravni-udaje.json",
])

const SKIP_DIR = /^(node_modules|\.git|\.next.*|\.medusa|\.pgdata|\.cms-.*|__tests__|e2e|docs|sandbox|target|documents)$/
const SKIP_FILE = /(\.test\.|\.spec\.|pnpm-lock|package-lock|setup\.mjs|shop\.config\.json|psc-obce|middleware\.ts$)/
const TEXT = /\.(ts|tsx|js|mjs|cjs|json|scss|css|html|template|rs)$/

let files = 0
let hits = 0
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIR.test(entry.name)) walk(full)
      continue
    }
    if (!TEXT.test(entry.name) || SKIP_FILE.test(entry.name)) continue
    const before = fs.readFileSync(full, "utf8")
    /* `let legacy = […]` ve Rustu poznává staré hodnoty šablony uložené v databázi — zůstává. */
    const kept = []
    let after = before.replace(/^.*let legacy = \[.*$/gm, (line) => `\u0000${kept.push(line) - 1}\u0000`)
    const rel = path.relative(ROOT, full).replaceAll("\\", "/")
    for (const [from, to] of icoFiles.has(rel) ? [...pairs, ["12345678", config.ico]] : pairs) {
      const parts = after.split(from)
      hits += parts.length - 1
      after = parts.join(to)
    }
    after = after.replace(/\u0000(\d+)\u0000/g, (_, index) => kept[Number(index)])
    if (after !== before) {
      files += 1
      if (WRITE) fs.writeFileSync(full, after)
    }
  }
}
for (const dir of ["medusa-backend", "backend", "storefront", "tools"]) walk(path.join(ROOT, dir))

console.log(`${WRITE ? "Změněno" : "Změnilo by se"}: ${hits} míst v ${files} souborech.`)
console.log(
  WRITE
    ? "Projděte git diff. Testy backendu mají zástupné hodnoty dál — některé čekají na „Demo Shop“, viz docs/SETUP.md."
    : "Zapíšete to s --write."
)
