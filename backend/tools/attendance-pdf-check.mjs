#!/usr/bin/env node
// Prezenční listina kurzu: PDF z obchodu (`storefront/src/lib/pdf/attendance-sheet.ts`,
// `POST /api/internal/pdf/render` s `document: "attendance-sheet"`) musí být bajtově
// stejné jako z Medusy (`backend/src/lib/course-attendance-pdf.ts`). Rust job
// `course-attendance-sheet` posílá obchodu hotové řádky — klíč souboru v úložišti nese
// otisk obsahu (sha256), stejné bajty = stejná adresa jako dřív.
//
//   node tools/attendance-pdf-check.mjs
//
// Medusí generátor se načte přímo z TypeScriptu; závislosti, které s PDF nesouvisí
// (kontejner, úložiště), nahradí prázdné moduly.
import crypto from "node:crypto"
import { register } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { renderPdf } from "./pdf-render.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const backend = path.resolve(here, "../../backend")
const stub = (code) => "data:text/javascript," + encodeURIComponent(code)
register(
  "data:text/javascript," +
    encodeURIComponent(`
import fs from "node:fs"
import { fileURLToPath } from "node:url"
const PARENT = ${JSON.stringify(pathToFileURL(path.join(backend, "package.json")).href)}
const STUBS = {
  "@medusajs/framework/utils": ${JSON.stringify(stub("export const ContainerRegistrationKeys = {}; export const Modules = {};"))},
  "./potvrzeni-zakazky/store": ${JSON.stringify(stub("export const PRIVATE_DOC = {}; export const resolveFixedKeyProvider = () => null; export const sha256Hex = () => '';"))},
}
export async function resolve(spec, ctx, next) {
  if (STUBS[spec]) return { url: STUBS[spec], shortCircuit: true }
  if (spec === "pdf-lib" || spec.startsWith("@pdf-lib/")) return next(spec, { ...ctx, parentURL: PARENT })
  if (spec.startsWith(".") && ctx.parentURL && !/[.][cm]?[jt]s$/.test(spec)) {
    const ts = new URL(spec + ".ts", ctx.parentURL)
    if (fs.existsSync(fileURLToPath(ts))) return { url: ts.href, shortCircuit: true }
  }
  return next(spec, ctx)
}`),
)
const medusa = await import(pathToFileURL(path.join(backend, "src/lib/course-attendance-pdf.ts")).href)
const lib = await import(pathToFileURL(path.join(backend, "src/lib/course-attendance.ts")).href)

const reservation = (i, o = {}) => ({
  id: `cr_${i}`,
  name: `Účastník ${i} Příjmení`,
  email: i % 3 ? `ucastnik${i}@example.test` : null,
  phone: i % 2 ? `+420 777 ${String(i).padStart(3, "0")} 111` : null,
  party_size: (i % 4) + 1,
  total_price: 900 * ((i % 4) + 1),
  paid_amount: i % 5 === 0 ? 900 : 0,
  payment_method: i % 2 ? "online" : "on_site",
  payment_status: i % 3 === 0 ? "paid" : "pending",
  status: i === 7 ? "cancelled" : "active",
  note: i % 4 === 0 ? "Vegetariánka, přijde o 10 minut později — prosím počkat s úvodem, děkuji. ".repeat(i % 8 ? 1 : 3) : null,
  payment_choice_pending: i === 11,
  ...o,
})

const cases = [
  { name: "malý termín", title: "Točení na kruhu", n: 3 },
  { name: "dlouhý název, víc stran", title: "Velký víkendový kurz glazování a výpalu — Raku, saggar a kouřové techniky pro pokročilé", n: 34 },
  { name: "bez rezervací s e-mailem a s haléři", title: "Malování na keramiku", n: 9, extra: { total_price: 1234.5 } },
]

let ok = 0
for (const c of cases) {
  const rows = lib.attendanceRows(Array.from({ length: c.n }, (_, i) => reservation(i + 1, c.extra)))
  const input = {
    termId: "ct_01M9ABCDEF",
    courseTitle: c.title,
    courseDate: "sobota 12. prosince 2026 v 10:00",
    courseLocation: "Dílna Zahrada",
    courseDuration: "2,5 hodiny",
    rows,
  }
  const a = Buffer.from(await medusa.generateAttendanceSheetPdf(input))
  const b = Buffer.from(await renderPdf({ document: "attendance-sheet", input: JSON.parse(JSON.stringify(input)) }))
  const sha = (x) => crypto.createHash("sha256").update(x).digest("hex")
  const same = a.equals(b)
  if (same) ok++
  console.log(`${same ? "✓" : "✗"} ${c.name}: ${rows.length} řádků, ${a.length} B, sha ${sha(a).slice(0, 16)} ${same ? "" : `≠ ${sha(b).slice(0, 16)} (${b.length} B)`}`)
}
console.log(`\nPrezenční listina: ${ok}/${cases.length} bajtově shodně`)
process.exit(ok === cases.length ? 0 : 1)
