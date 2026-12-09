// Krok 2 — srovnání: Medusa A (:9351, eshop_full_medusa) a Rust B (:9352, eshop_full_rust,
// bez Medusy) dostanou týž příběh krok po kroku. Porovná se každá odpověď, v kontrolních
// bodech celý stav databáze a všechna volání mocku; pak jednou každý job a závěrečný stav.
// Záměrné odchylky (`deliberate`, bezpečnostní opravy) běží až po jobech: kontrolní bod za nimi
// počítá jen řádky a volání, které přibyly proti předchozímu bodu — ty patří odchylce.
import fs from "node:fs"
import path from "node:path"
import { DB, PORTS, backend, dbUrl, exe, here, medusaCli, medusaEnv, outDir, pg, rsRoot, rustEnv } from "./config.mjs"
import { compareState, explainTable } from "./dbstate.mjs"
import { callsOf } from "./mock.mjs"
import { NOT_COMPARED, RACE_LINE, diff, pairing, rawCall } from "./normalize.mjs"
import { isStudio, routeKey } from "./owners.mjs"
import { run, sleep, stop } from "./procs.mjs"
import { startMedusa, startRust } from "./seed.mjs"
import { loadFixtures, makeSide, story } from "./story.mjs"

const ROUTE_404 = /^Route (GET|POST|PUT|PATCH|DELETE) .+ not found$/
/** Odpověď Rustu „tohle neumím a Medusa není“ (404 bez handleru, 503 zápis bez Medusy, 502). */
export const needsMedusa = (r) =>
  (r.status === 404 && ROUTE_404.test(r.body?.message ?? "")) ||
  (r.status === 503 && /MEDUSA_URL chybí/.test(r.body?.message ?? JSON.stringify(r.body))) ||
  r.status === 502

const asList = (x) => (Array.isArray(x) ? x : [x])

/** Volání mocku obou stran (od-do) → normalizované multimnožiny; nová id spárovaná po trasách. */
const mockPair = (from, to, P, fromB = from, toB = to) => {
  const raw = (side, f, t) => callsOf(side, f).filter((c) => c.at <= t && !NOT_COMPARED(c)).map(rawCall)
  const ra = raw("a", from, to)
  const rb = raw("b", fromB, toB)
  const group = (xs) => xs.reduce((m, x) => m.set(x.route.replace(/MOCK-\d{4}-[0-9A-Z]{4}/, ""), [...(m.get(x.route.replace(/MOCK-\d{4}-[0-9A-Z]{4}/, "")) ?? []), x]), new Map())
  const ga = group(ra)
  const gb = group(rb)
  for (const [k, xs] of ga) if (gb.has(k)) P.bindLists(xs, gb.get(k))
  // Obnova obchodu je idempotentní: Medusa ji volá za každou událost (u přepočtu cen 92×),
  // Rust jednou za změnu — srovnává se, CO se obnovilo, ne kolikrát.
  const once = (xs) => xs.filter((x, i) => !x.startsWith('{"body":') || !x.includes('"route":"POST /api/revalidate"') || xs.indexOf(x) === i)
  return { ca: once(ra.map((c) => JSON.stringify(P.na(c))).sort()), cb: once(rb.map((c) => JSON.stringify(P.nb(c))).sort()) }
}

const multisetDiff = (a, b) => {
  const count = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map())
  const ma = count(a), mb = count(b)
  const onlyA = [], onlyB = []
  for (const [k, n] of ma) for (let i = mb.get(k) ?? 0; i < n; i++) onlyA.push(k)
  for (const [k, n] of mb) for (let i = ma.get(k) ?? 0; i < n; i++) onlyB.push(k)
  return { onlyA, onlyB }
}

const routeOfCall = (s) => JSON.parse(s).route
const summarizeCalls = (xs) => {
  const by = {}
  for (const x of xs) by[routeOfCall(x)] = (by[routeOfCall(x)] ?? 0) + 1
  return Object.entries(by).map(([r, n]) => `${r} ×${n}`).join(", ")
}

/** Seznam jobů: název z `config` TS souboru ↔ soubor. */
export const jobList = () =>
  fs.readdirSync(path.join(backend, "src/jobs")).filter((f) => f.endsWith(".ts"))
    .map((f) => {
      const src = fs.readFileSync(path.join(backend, "src/jobs", f), "utf8")
      const m = /export const config[\s\S]*?name:\s*"([^"]+)"/.exec(src)
      return m ? { file: f.replace(/\.ts$/, ""), name: m[1] } : null
    }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name))


export async function comparePhase(R) {
  const step = R.section("2. Srovnání: Medusa :9351 ↔ Rust :9352 (bez Medusy)")
  const results = (R.data.compare = { steps: [], checkpoints: [], jobs: [], race: 0 })
  R.data.needsMedusa ??= []
  const [medusa, rust] = await Promise.all([
    startMedusa("compare-medusa", "a", DB.medusa, PORTS.medusa),
    startRust("compare-rust", "b", DB.rust, PORTS.rust),
  ])
  const dbA = await pg(dbUrl(DB.medusa))
  const dbB = await pg(dbUrl(DB.rust))
  try {
    const fx = await loadFixtures(dbA)
    const runTag = Date.now().toString(36)
    await sleep(1500)
    const since = Date.now()
    const sides = { a: makeSide({ side: "a", base: `http://localhost:${PORTS.medusa}`, fx, run: runTag }), b: makeSide({ side: "b", base: `http://localhost:${PORTS.rust}`, fx, run: runTag }) }
    for (const [s, db] of [["a", dbA], ["b", dbB]]) {
      sides[s].orderOfCart = async (cart) => (await db.query(`select order_id from order_cart where cart_id = $1 and deleted_at is null`, [cart])).rows[0]?.order_id
      sides[s].pcOfCart = async (cart) => (await db.query(`select payment_collection_id from cart_payment_collection where cart_id = $1 and deleted_at is null order by created_at desc`, [cart])).rows[0]?.payment_collection_id
    }
    const P = pairing(since)
    let phase = ""
    let lastCheckpoint = since
    // řádky „jen A / jen B“ minulého bodu (tabulka → multimnožina) — pro body záměrné odchylky
    let prevOnly = new Map()

    /** `deliberate` = důvod: rozdíly, které přibyly proti minulému bodu, jsou její následek. */
    const checkpoint = async (label, deliberate = null) => {
      await sleep(5000) // odložené účinky (e-maily, obnova obchodu po 2 s, PDF)
      const now = Date.now()
      const st = await compareState(dbA, dbB, since)
      const { ca, cb } = mockPair(lastCheckpoint, now, P)
      const md = multisetDiff(ca, cb)
      lastCheckpoint = now
      const only = new Map(st.differ.map((d) => [d.t, { a: d.onlyA, b: d.onlyB }]))
      const fresh = (xs, old) => {
        const left = [...(old ?? [])]
        return xs.filter((x) => {
          const i = left.indexOf(x)
          if (i < 0) return true
          left.splice(i, 1)
          return false
        })
      }
      const differ = st.differ.map((d) => {
        const old = prevOnly.get(d.t)
        const newA = fresh(d.onlyA, old?.a)
        const newB = fresh(d.onlyB, old?.b)
        // v bodě záměrné odchylky: rozdíl jen z nových řádků = její následek
        const isDeliberate = Boolean(deliberate) && newA.length + newB.length === d.onlyA.length + d.onlyB.length
        return { t: d.t, deliberate: isDeliberate, a: d.a, b: d.b, onlyA: d.onlyA.length, onlyB: d.onlyB.length, why: explainTable(d) }
      })
      prevOnly = only
      const real = differ.filter((d) => !d.deliberate)
      const mockDeliberate = Boolean(deliberate) && (md.onlyA.length + md.onlyB.length > 0)
      const cp = { label, deliberate, tables: st.tables, same: st.same, artifacts: st.artifacts, differ, mock: { a: ca.length, b: cb.length, onlyA: md.onlyA, onlyB: md.onlyB, deliberate: mockDeliberate } }
      results.checkpoints.push(cp)
      step(`DB „${label}“: ${st.same}/${st.tables} tabulek shodně${deliberate && differ.length ? ` (${differ.length - real.length} jen následkem záměrné odchylky)` : ""}`, real.length === 0,
        [differ.map((d) => `${d.t}${d.deliberate ? " ≈" : ""} (A ${d.a}/B ${d.b})`).slice(0, 14).join(", "), st.artifacts ? `+ ${st.artifacts} měkce smazaných odkazů po kompenzaci Medusy` : "", deliberate && differ.length ? `≈ ${deliberate}` : ""].filter(Boolean).join(" · "))
      step(`mock „${label}“: A ${ca.length} / B ${cb.length} volání${mockDeliberate ? " (≈ záměrná odchylka)" : ""}`, (!md.onlyA.length && !md.onlyB.length) || mockDeliberate,
        [md.onlyA.length ? `jen A: ${summarizeCalls(md.onlyA)}` : "", md.onlyB.length ? `jen B: ${summarizeCalls(md.onlyB)}` : ""].filter(Boolean).join(" · "))
    }

    const runItems = async (items) => {
      for (const item of items) {
        if (item.phase) {
          phase = item.phase
          console.log(`  — ${phase}`)
          continue
        }
        if (item.checkpoint) {
          await checkpoint(item.checkpoint, item.deliberate ?? null)
          continue
        }
        const ra = asList(await item.run(sides.a))
        const rb = asList(await item.run(sides.b))
        const d = []
        for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
          const xa = { s: ra[i]?.status, b: ra[i]?.body }
          const xb = { s: rb[i]?.status, b: rb[i]?.body }
          P.bind(xa, xb)
          for (const l of diff(P.na(xa), P.nb(xb))) (RACE_LINE.test(l) ? results.race++ : d.push(l))
        }
        const missing = rb.filter(needsMedusa)
        for (const r of missing) R.data.needsMedusa.push({ method: r.method, path: r.path, where: "srovnání" })
        // „studio“: routa záměrně přesunutá do ValeCMS Studia (newsletter) — bez Medusy se čeká.
        const kind = !d.length ? "same" : item.deliberate ? "deliberate" : missing.length && missing.every((r) => isStudio(r.method, r.path)) ? "studio" : missing.length ? "needs-medusa" : "mismatch"
        results.steps.push({ phase, name: item.name, kind, deliberate: item.deliberate ?? null, a: ra.map((r) => `${r.method} ${routeKey(r.method, r.path).split(" ")[1]} → ${r.status}`).join("; "), sa: ra.map((r) => r.status), sb: rb.map((r) => r.status), eb: rb.map((r) => r.engine), diff: d.slice(0, 8) })
        console.log(`    ${MARK[kind]} ${item.name.padEnd(46)} A ${ra.map((r) => r.status).join(",")} | B ${rb.map((r) => `${r.status}${r.engine === "rust" ? "" : ` ${r.engine}`}`).join(",")}`)
        if (kind === "mismatch" || kind === "needs-medusa") for (const l of d.slice(0, 4)) console.log(`        ${l}`)
      }
    }

    // Příběh do první fáze `afterJobs` (záměrné odchylky), pak joby, pak zbytek.
    const all = story()
    const cut = all.findIndex((x) => x.afterJobs)
    await runItems(cut < 0 ? all : all.slice(0, cut))

    // Joby: každý jednou, oba ve stejném „teď“ (zastavený čas TS / JOBS_NOW Rustu). Medusa
    // všechny v jednom `medusa exec` (run-ts-jobs.ts, okno jobu podle vypsaných časů), Rust po jednom.
    console.log("  — joby")
    const anchor = new Date(Math.floor(Date.now() / 60000) * 60000 + 30000).toISOString()
    const runTs = path.relative(backend, path.join(here, "run-ts-jobs.ts")).replaceAll("\\", "/")
    const jobs = jobList()
    const ta = await run("jobs-a", process.execPath, [medusaCli, "exec", runTs, ...jobs.map((j) => j.file)], {
      cwd: backend, timeout: 30 * 60_000,
      env: { ...medusaEnv("a", DB.medusa, PORTS.medusa), JOBS_CHECK_NOW: anchor, LOG_LEVEL: "warn" },
    })
    const winA = new Map(ta.log.split(/\r?\n/).filter((l) => l.startsWith("[full-test-job] ")).map((l) => JSON.parse(l.slice(16))).map((x) => [x.file, x]))
    for (const j of jobs) {
      const t0 = Date.now()
      const tb = await run(`job-b-${j.name}`, exe, ["job", j.name], { cwd: rsRoot, timeout: 180_000, env: { ...rustEnv("b", DB.rust, PORTS.rust), ...JOB_STOREFRONT("b"), JOBS_NOW: anchor, RUST_LOG: "backend_rs=warn" } })
      await sleep(1500)
      const wa = winA.get(j.file)
      const okA = Boolean(wa?.ok)
      const missing = /v Rustu zatím není/.test(tb.log)
      const okB = tb.code === 0
      const { ca, cb } = mockPair(wa?.start ?? 0, wa?.end ?? 0, P, t0, Date.now())
      const md = multisetDiff(ca, cb)
      if (missing) R.data.needsMedusa.push({ method: "JOB", path: j.name, where: "job" })
      const kind = missing ? (/newsletter/.test(j.name) ? "studio" : "needs-medusa") : okA === okB && !md.onlyA.length && !md.onlyB.length ? "same" : "mismatch"
      results.jobs.push({ name: j.name, kind, okA, okB, a: ca.length, b: cb.length, onlyA: md.onlyA.slice(0, 4), onlyB: md.onlyB.slice(0, 4), errB: okB ? "" : tb.log.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300), errA: okA ? "" : wa ? wa.err : `job neproběhl (${ta.log.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 250)})` })
      console.log(`    ${MARK[kind]} job ${j.name.padEnd(34)} A ${okA ? "ok" : "chyba"} ${ca.length} vol. | B ${missing ? "jen Medusa" : okB ? "ok" : "chyba"} ${cb.length} vol.`)
    }
    await checkpoint("po jobech (závěrečný stav)")
    if (cut >= 0) await runItems(all.slice(cut))

    const by = (k) => results.steps.filter((s) => s.kind === k).length
    const total = results.steps.length
    step(`kroky příběhu: ${by("same")}/${total} shodně`, by("mismatch") + by("needs-medusa") === 0,
      `rozdíl ${by("mismatch")}, chybí Medusa ${by("needs-medusa")}, záměrné odchylky ${by("deliberate")}, přesunuto do Studia ${by("studio")}`)
    const jb = (k) => results.jobs.filter((s) => s.kind === k).length
    step(`joby: ${jb("same")}/${results.jobs.length} shodně`, jb("mismatch") + jb("needs-medusa") === 0, `rozdíl ${jb("mismatch")}, jen v Meduse ${jb("needs-medusa")}`)
    fs.writeFileSync(path.join(outDir, "compare.json"), JSON.stringify(results, null, 1))
  } finally {
    await dbA.end()
    await dbB.end()
    await stop(medusa)
    await stop(rust)
  }
  return [compareDetails(R.data.compare)]
}

const MARK = { same: "✓", mismatch: "✗", "needs-medusa": "✗", deliberate: "≈", studio: "→" }
const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").replace(/`/g, "'")
export const compareDetails = (c) => {
  const L = ["## Srovnání — podrobně", ""]
  L.push("Značky: ✓ shodně · ✗ rozdíl (nebo Rust bez Medusy routu neumí) · ≈ záměrná odchylka (bezpečnostní oprava, důvod v řádku) · → přesunuto do Studia (newsletter, soubory adminu — není selhání)", "")
  L.push("| | Fáze | Krok | A | B | První rozdíl |", "|---|---|---|---|---|---|")
  for (const s of c.steps) {
    L.push(`| ${MARK[s.kind]} | ${esc(s.phase)} | ${esc(s.name)} | ${s.sa.join(",")} | ${s.sb.join(",")} | ${s.kind === "same" ? "" : esc(s.kind === "deliberate" ? s.deliberate : s.kind === "studio" ? "přesunuto do Studia" : `${s.kind === "needs-medusa" ? "chybí Medusa — " : ""}${s.diff[0] ?? ""}`).slice(0, 220)} |`)
  }
  L.push("", "### Kontrolní body", "")
  for (const cp of c.checkpoints) {
    L.push(`**${cp.label}** — DB ${cp.same}/${cp.tables} tabulek shodně${cp.artifacts ? ` (+ ${cp.artifacts} měkce smazaných odkazů po kompenzaci Medusy, nesrovnává se)` : ""}; mock A ${cp.mock.a} / B ${cp.mock.b} volání${cp.deliberate ? ` · ≈ ${cp.deliberate}` : ""}`, "")
    if (cp.differ.length) {
      L.push("| | Tabulka | řádků A | řádků B | jen A | jen B | Proč (nejbližší řádek) |", "|---|---|---|---|---|---|---|")
      for (const d of cp.differ) L.push(`| ${d.deliberate ? "≈" : "✗"} | ${d.t} | ${d.a} | ${d.b} | ${d.onlyA} | ${d.onlyB} | ${esc(d.why).slice(0, 300)} |`)
      L.push("")
    }
    if (cp.mock.onlyA.length || cp.mock.onlyB.length) {
      const m = cp.mock.deliberate ? "≈ " : ""
      if (cp.mock.onlyA.length) L.push(`- ${m}volání jen A: ${esc(summarizeCalls(cp.mock.onlyA))}`)
      if (cp.mock.onlyB.length) L.push(`- ${m}volání jen B: ${esc(summarizeCalls(cp.mock.onlyB))}`)
      L.push("")
    }
  }
  L.push("### Joby", "", "| | Job | A | B | Volání A/B | Rozdíl |", "|---|---|---|---|---|---|")
  for (const j of c.jobs) {
    const d = [j.onlyA.length ? `jen A: ${summarizeCalls(j.onlyA)}` : "", j.onlyB.length ? `jen B: ${summarizeCalls(j.onlyB)}` : "", j.errB ? `B: ${j.errB}` : "", j.errA ? `A: ${j.errA}` : ""].filter(Boolean).join(" · ")
    L.push(`| ${MARK[j.kind]} | ${j.name} | ${j.okA ? "ok" : "chyba"} | ${j.kind === "needs-medusa" ? "jen Medusa" : j.okB ? "ok" : "chyba"} | ${j.a}/${j.b} | ${esc(d).slice(0, 300)} |`)
  }
  return L.join("\n")
}

/** Rust v jobech volá veřejnou adresu obchodu (heartbeat CMS, hlídka) napřímo; Medusa přes pojistku
 *  na mock. Rustu se proto při jobech dá adresa obchodu na mocku (odkazy normalizuje `pairing`). */
const JOB_STOREFRONT = (side) => ({ STOREFRONT_PUBLIC_URL: `http://127.0.0.1:${PORTS.mock}/${side}/ext/obchod.test` })
