#!/usr/bin/env node
// Celý test 1:1 Rust ↔ Medusa na čistých databázích.
//
//   node backend-rs/tools/full-test/run.mjs                 # všechno (1–3), ~30–60 min
//   node backend-rs/tools/full-test/run.mjs --skip-seed     # znovu nad existující kopií seedu (kopie se obnoví)
//   node backend-rs/tools/full-test/run.mjs --phases=seed,compare,alone,storefront,crawl
//
// 1. seed       prázdná DB → medusa db:migrate → seed projektu → katalog a data obchodu
//               → kopie pro Medusu, Rust a „Rust sám“; backend-rs migrate = stejné schéma?
// 2. compare    Medusa :9351 (eshop_full_medusa) vs Rust :9352 (eshop_full_rust, bez Medusy):
//               týž příběh krok po kroku (odpovědi, volání mocku), kontrolní body stavu DB,
//               joby jednou, závěrečný rozdíl DB
// 3. alone      Rust :9353 (eshop_full_alone, bez Medusy): (a) týž příběh, (b) storefront
//               :8150 nad Rustem v Playwrightu, (c) admin /app přes Rust (admin-crawl.mjs)
// Výsledek: backend-rs/docs/full-test-report.md
//
// Předpoklady: místní Postgres :55432 (`node local/stack.mjs start`), R2 :9900, přeložený
// `backend-rs` (cargo build --release), node_modules backendu a storefrontu (ve worktree junction).
// Nic skutečného se nevolá — ComGate, iDoklad, ČP, Zásilkovna, e-maily, obnova obchodu jdou na mock :9354.
import fs from "node:fs"
import { DB, exe } from "./config.mjs"
import { startMock } from "./mock.mjs"
import { createReport, writeReport } from "./report.mjs"
import { seedPhase, cloneDb } from "./seed.mjs"

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=") ?? d
const ALL = ["seed", "compare", "alone", "storefront", "crawl"]
let phases = arg("phases", ALL.join(",")).split(",")
if (process.argv.includes("--skip-seed")) phases = phases.filter((p) => p !== "seed")
if (!fs.existsSync(exe)) throw new Error(`Chybí ${exe} — nejdřív cargo build --release`)

const R = createReport()
const mock = await startMock()
const extra = []
let failed = false
try {
  if (phases.includes("seed")) await seedPhase(R)
  else {
    // Nad existujícím seedem: čerstvé kopie, ať je každý běh od stejného stavu.
    for (const to of [DB.medusa, DB.rust, DB.alone]) await cloneDb(DB.seed, to)
    R.section("1. Čistý začátek")("(přeskočeno — kopie ze stávajícího eshop_full_seed)", null)
  }
  if (phases.includes("compare")) {
    const { comparePhase } = await import("./compare.mjs")
    extra.push(...(await comparePhase(R)))
  }
  if (phases.some((p) => ["alone", "storefront", "crawl"].includes(p))) {
    const { alonePhase } = await import("./alone.mjs")
    extra.push(...(await alonePhase(R, phases)))
  }
} catch (e) {
  failed = true
  console.error(e)
  R.section("Přerušeno")(String(e?.message ?? e).slice(0, 500), false)
} finally {
  const { ownersSummary } = await import("./owners.mjs")
  extra.push(ownersSummary(R))
  const file = writeReport(R, extra)
  console.log(`\nZpráva: ${file}`)
  mock.close()
}
process.exit(failed ? 1 : 0)
