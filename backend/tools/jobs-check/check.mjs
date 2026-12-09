// Srovnání jobů Medusa ↔ Rust nad stejnou výchozí situací.
//
//   node backend-rs/tools/jobs-check/check.mjs                 # všechny scénáře
//   node backend-rs/tools/jobs-check/check.mjs --only=digest   # jen scénáře s tímhle v názvu
//
// Pro každý scénář:
//   1. vyčistí testovací databázi (jen `*_jobs` / `*_test`, nikdy `eshop`) a nahraje výchozí data,
//   2. pustí TS job přes `medusa exec` (backend/, TZ=UTC, NODE_OPTIONS=--require guard.cjs —
//      žádné volání ven, cizí hosty jdou na mock jako `/ext/<host>/…`),
//   3. sejme stav: řádky vybraných tabulek + volání mocku (e-maily, ComGate…),
//   4. totéž znovu pro `backend-rs job <název>`,
//   5. porovná (bez id a časů) a vypíše rozdíly.
//
// Předpoklady: `backend/node_modules`, `ENGINE_WRITE=1 cargo run -- migrate` nad testovací
// databází, přeložené backend-rs. Worktree bez node_modules: `JOBS_CHECK_BACKEND=<hlavní
// strom>/backend` — TS joby se pustí z backendu hlavního stromu (žádná junction).

import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { scenarios as scenarios1 } from "./scenarios.mjs"
import { scenarios2 } from "./scenarios2.mjs"
import { scenarios3 } from "./scenarios3.mjs"

const scenarios = [...scenarios1, ...scenarios2, ...scenarios3]

const here = path.dirname(fileURLToPath(import.meta.url))
const rsRoot = path.resolve(here, "../..")
const repo = path.resolve(rsRoot, "..")
const backend = process.env.JOBS_CHECK_BACKEND ? path.resolve(process.env.JOBS_CHECK_BACKEND) : path.join(repo, "backend")

const readEnv = (file) =>
  fs.existsSync(file)
    ? Object.fromEntries(
        fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"(.*)"$/, "$1")]),
      )
    : {}
const fileEnv = { ...readEnv(path.join(backend, ".env")), ...readEnv(path.join(rsRoot, ".env")) }
const DATABASE_URL = process.env.JOBS_TEST_DATABASE_URL || fileEnv.DATABASE_URL
const dbName = new URL(DATABASE_URL).pathname.slice(1)
if (!/_(jobs|test)$/.test(dbName)) throw new Error(`Databáze ${dbName} nekončí na _jobs/_test — srovnání maže tabulky, nepouštím.`)

const modules = process.env.BACKEND_NODE_MODULES || path.join(backend, "node_modules")
const pgDir = fs.readdirSync(path.join(modules, ".pnpm")).filter((d) => /^pg@\d/.test(d)).sort().pop()
const require = createRequire(path.join(modules, ".pnpm", pgDir, "node_modules/pg/package.json"))
const { Client } = require("pg")
const db = new Client({ connectionString: DATABASE_URL })
await db.connect()

const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7)
// `JOBS_CHECK_EXE` — jiná binárka (např. release), jinak ladicí překlad.
const exe = process.env.JOBS_CHECK_EXE || path.join(rsRoot, "target/debug", process.platform === "win32" ? "backend-rs.exe" : "backend-rs")

// --- mock ------------------------------------------------------------------
let calls = []
let replies = []
const mock = http.createServer((req, res) => {
  let body = ""
  req.on("data", (c) => (body += c))
  req.on("end", () => {
    const u = new URL(req.url, "http://x")
    calls.push({ method: req.method, path: u.pathname, query: u.search, body })
    const route = `${req.method} ${u.pathname}`
    // `query` = podřetězec dekódovaného dotazu (stejná cesta, jiný parametr — kalkulačka ČP).
    const q = (() => { try { return decodeURIComponent(u.search) } catch { return u.search } })()
    // PDF dokladů vykreslí stejný kód jako obchod (`../pdf-render.mjs`).
    if (route === "POST /api/internal/pdf/render") {
      return import("../pdf-render.mjs")
        .then(({ renderPdf }) => renderPdf(JSON.parse(body || "{}")))
        .then((bytes) => {
          res.writeHead(200, { "content-type": "application/pdf" })
          res.end(Buffer.from(bytes))
        })
        .catch((e) => {
          res.writeHead(500, { "content-type": "application/json" })
          res.end(JSON.stringify({ message: String(e?.message ?? e) }))
        })
    }
    const r = replies.find((x) => (x.route.endsWith("*") ? route.startsWith(x.route.slice(0, -1)) : x.route === route) && (!x.query || q.includes(x.query)))
    if (!r) {
      res.writeHead(404, { "content-type": "application/json" })
      return res.end(JSON.stringify({ message: "mock: no route" }))
    }
    res.writeHead(r.status ?? 200, { "content-type": r.type ?? "application/json" })
    // `{MOCK}` v těle = adresa mocku (obchod se ohlašuje svou adresou).
    res.end((typeof r.body === "string" ? r.body : JSON.stringify(r.body)).replaceAll("{MOCK}", MOCK))
  })
})
// Spojení drží mock déle než klient (Node zavírá nečinné spojení po 5 s, reqwest ho drží 90 s):
// jinak Rust občas pošle žádost do právě zavíraného spojení a dostane „error sending request“
// místo odpovědi mocku (scénář cp-cenik-zive, mezi zeměmi čeká).
mock.keepAliveTimeout = 120_000
mock.headersTimeout = 121_000
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok))
// Vykreslovač PDF (import TS obchodu) se načítá poprvé několik sekund — zahřát předem, ať
// první scénář s PDF (prezenční listina) nedostane TS job po svém časovém limitu bez přílohy.
await import("../pdf-render.mjs").catch(() => null)
const MOCK = `http://127.0.0.1:${mock.address().port}`
const EMAIL_OK = { route: "POST /api/internal/email/send", body: { id: "em_mock", status: "sent", subject: "x" } }

// --- databáze --------------------------------------------------------------
const KEEP = ["currency", "region_country", "notification_provider", "payment_provider", "fulfillment_provider", "tax_provider",
  "mikro_orm_migrations", "link_module_migrations", "script_migrations", "rs_migrations"]
const reset = async () => {
  const { rows } = await db.query(
    `select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r','p') and not (c.relname = any($1))`, [KEEP])
  await db.query(`truncate ${rows.map((r) => `"${r.t}"`).join(", ")} cascade`)
}

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/
const norm = (v) => {
  if (Array.isArray(v)) return v.map(norm)
  if (v && typeof v === "object") {
    if (v instanceof Date) return "<čas>"
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]))
  }
  if (typeof v === "string" && ISO.test(v)) return "<čas>"
  // Klíč nahraného souboru (`…-<ULID>.pdf`) a podpis soukromé adresy jsou u každého běhu jiné.
  if (typeof v === "string") return v.replace(/-[0-9A-HJKMNP-TV-Z]{26}.pdf/g, "-<ulid>.pdf").replace(/X-Amz-(Date|Signature)=[^&"]+/g, "X-Amz-$1=<x>")
  return v
}

const snapshot = async (sc) => {
  const out = {}
  for (const [name, sql] of Object.entries(sc.tables)) out[name] = norm((await db.query(sql)).rows)
  out.calls = calls
    .filter((c) => !c.path.startsWith("/ext/") || !sc.ignoreExt?.some((p) => c.path.startsWith(p)))
    // Telemetrie CLI Medusy (odložený proces) — dorazí klidně až během běhu Rustu.
    .filter((c) => !c.path.startsWith("/ext/telemetry.medusa-commerce.com/"))
    // `ignoreCalls` — volání, která dělá jen jedna strana z povahy přepisu (Rust → ověřené oznámení Medusy).
    .filter((c) => !sc.ignoreCalls?.some((p) => c.path.startsWith(p)))
    .map((c) => {
      let body = c.body
      try { body = norm(JSON.parse(c.body)) } catch {}
      if (body && typeof body === "object") delete body.idempotency_key
      return { route: `${c.method} ${c.path}${c.query}`, body }
    })
    // `ignoreTemplates` — e-maily, které v Meduse pošle odběratel události vydané ověřeným
    // oznámením (Rust ho volá, mock ho jen potvrdí).
    .filter((c) => !sc.ignoreTemplates?.includes(c.body?.template))
    // `onceRoutes` — dotaz, který TS opakuje uvnitř workflow, jež v Rustu běží v Meduse (stačí jednou).
    .filter((c, i, all) => !sc.onceRoutes?.includes(c.route) || all.findIndex((x) => x.route === c.route) === i)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return out
}

const run = (cmd, args, env, cwd) =>
  new Promise((ok) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let log = ""
    p.stdout.on("data", (d) => (log += d))
    p.stderr.on("data", (d) => (log += d))
    p.on("close", (code) => ok({ code, log }))
  })

const sharedEnv = (sc) => ({
  DATABASE_URL,
  STOREFRONT_INTERNAL_URL: MOCK,
  STOREFRONT_PUBLIC_URL: "https://obchod.test",
  SERVICE_PAIR_SECRET: "pair-check",
  BACKEND_PUBLIC_URL: "https://admin.obchod.test",
  COMGATE_MERCHANT: "123456",
  COMGATE_SECRET: "tajne-check",
  OWNER_NOTIFICATION_EMAIL: "",
  DEV_NOTIFICATION_EMAIL: "",
  RESEND_DAILY_QUOTA: "0",
  RESEND_FROM_EMAIL: "",
  // `{MOCK}` v hodnotě = adresa mocku (služba, kterou obě strany volají napřímo).
  ...Object.fromEntries(Object.entries(sc.env ?? {}).map(([k, v]) => [k, String(v).replaceAll("{MOCK}", MOCK)])),
})

const runTs = (sc) =>
  run(process.execPath, [path.join(modules, "@medusajs/cli/cli.js"), "exec", path.relative(backend, path.join(here, "run-ts-job.ts")).replaceAll("\\", "/"), sc.tsFile], {
    ...sharedEnv(sc),
    TZ: "UTC",
    NODE_OPTIONS: `--require ${path.join(here, "guard.cjs")}`,
    JOBS_CHECK_MOCK: MOCK,
    JOBS_CHECK_NOW: sc.anchor,
    MEDUSA_DISABLE_TELEMETRY: "true",
    LOG_LEVEL: "warn",
  }, backend)

const runRs = (sc) =>
  run(exe, ["job", sc.job], {
    ...sharedEnv(sc),
    ENGINE_WRITE: "1",
    JOBS_NOW: sc.anchor,
    COMGATE_API_URL: `${MOCK}/ext/payments.comgate.cz/v2.0`,
    CNB_RATES_URL: `${MOCK}/ext/www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt`,
    CP_KALKULACKA_URL: `${MOCK}/ext/www.postaonline.cz/kalkulacka-postovneho`,
    RESEND_API_URL: `${MOCK}/ext/api.resend.com`,
    MEDUSA_URL: MOCK,
    // Každé další volání ven (HEAD přílohy na `BACKEND_PUBLIC_URL`, …) na mock jako
    // `/ext/<host>/…` — stejně jako pojistka u TS. Bez toho Rust zkoušel skutečnou doménu
    // (`admin.obchod.test`) a podle DNS příloha jednou prošla, jindy ne.
    EXTERNAL_MOCK_URL: MOCK,
    RUST_LOG: "backend_rs=warn",
  }, rsRoot)

const diff = (a, b, p = "") => {
  if (JSON.stringify(a) === JSON.stringify(b)) return []
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])]
    return keys.flatMap((k) => diff(a[k], b[k], `${p}/${k}`))
  }
  return [`${p}: TS ${JSON.stringify(a)?.slice(0, 300)}  ≠  RS ${JSON.stringify(b)?.slice(0, 300)}`]
}

let failed = 0
for (const sc of scenarios.filter((s) => !only || s.name.includes(only))) {
  const results = {}
  // Jeden okamžik pro oba běhy: výchozí data i „teď“ jobu (JOBS_CHECK_NOW / JOBS_NOW).
  const anchor = sc.now ?? new Date(Math.floor(Date.now() / 60000) * 60000 + 30000).toISOString()
  sc.anchor = anchor
  for (const side of ["ts", "rs"]) {
    await reset()
    if (sc.fixture) await db.query(sc.fixture.replaceAll("now()", `'${anchor}'::timestamptz`))
    // Obchod existuje vždy (Medusa ho při startu založí sama) — jinak by TS
    // poslal právní údaje z výchozího obchodu a Rust `null`.
    await db.query("insert into store (id, name) select 'store_default', 'Medusa Store' where not exists (select 1 from store)")
    calls = []
    replies = [...(sc.replies ?? []), EMAIL_OK]
    const t0 = Date.now()
    const r = side === "ts" ? await runTs(sc) : await runRs(sc)
    // Node na Windows občas spadne až při ukončení (libuv „UV_HANDLE_CLOSING“) —
    // rozhoduje, že job doběhl.
    if (side === "ts" && r.code !== 0 && r.log.includes("[jobs-check] TS job")) r.code = 0
    // `--log` = výstup obou běhů i při úspěchu (varování Rustu, logy TS jobu).
    if (r.code !== 0 || process.argv.includes("--log")) {
      console.log(`  ${side} skončil kódem ${r.code}\n${r.log.split("\n").slice(-25).join("\n")}`)
    }
    results[side] = { ...(await snapshot(sc)), exit: r.code === 0 ? "ok" : "chyba" }
    results[side].ms = Date.now() - t0
  }
  const { ms: tsMs, ...ts } = results.ts
  const { ms: rsMs, ...rs } = results.rs
  const d = diff(ts, rs)
  const counts = Object.entries(ts).filter(([k]) => k !== "exit").map(([k, v]) => `${k} ${Array.isArray(v) ? v.length : "-"}`).join(", ")
  if (d.length) {
    failed++
    console.log(`✗ ${sc.name}  (TS ${tsMs} ms, Rust ${rsMs} ms)`)
    for (const line of d.slice(0, 30)) console.log(`    ${line}`)
    if (process.argv.includes("--dump")) console.log(JSON.stringify({ ts, rs }, null, 1))
  } else {
    console.log(`✓ ${sc.name}  [${counts}]  (TS ${tsMs} ms, Rust ${rsMs} ms)`)
    if (process.argv.includes("--dump")) console.log(JSON.stringify(ts, null, 1))
  }
}
await reset()
await db.end()
mock.close()
process.exit(failed ? 1 : 0)
