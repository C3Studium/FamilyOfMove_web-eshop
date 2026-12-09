// Krok 3 — Rust sám (:9353, eshop_full_alone, MEDUSA_URL prázdné, ENGINE_WRITE=1):
//   (a) týž příběh jako ve srovnání + joby — počítá se, co skončí „Medusa chybí“ (404 bez
//       handleru, 503, 502) a co spadne jinak (5xx),
//   (b) skutečný storefront :8150 nad Rustem v Playwrightu (`storefront.mjs`),
//   (c) admin /app přes Rust (`admin-crawl.mjs`): soubory adminu bez Medusy nejsou, proto je
//       vydá mock (`/__nomedusa`, z Medusy se zapnutým adminem); každý další požadavek, který by
//       Rust předal Meduse, dostane 404 a zapíše se.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { DB, PORTS, dbUrl, exe, medusaEnv, outDir, pg, rsRoot, rustEnv, tools } from "./config.mjs"
import { needsMedusa, jobList } from "./compare.mjs"
import { nomedusa, setAdminOrigin } from "./mock.mjs"
import { isStudio, routeKey } from "./owners.mjs"
import { run, sleep, stop } from "./procs.mjs"
import { cloneDb, startMedusa, startRust } from "./seed.mjs"
import { loadFixtures, makeSide, story } from "./story.mjs"

const asList = (x) => (Array.isArray(x) ? x : [x])

export async function alonePhase(R, phases) {
  const out = []
  R.data.needsMedusa ??= []
  R.data.alone = { steps: [], jobs: [], storefront: null, crawl: null }
  let rust = phases.includes("alone") ? await startRust("alone-rust", "c", DB.alone, PORTS.alone) : null
  try {
    if (phases.includes("alone")) {
      const step = R.section("3a. Rust sám (:9353) — týž příběh")
      const db = await pg(dbUrl(DB.alone))
      try {
        const fx = await loadFixtures(db)
        const S = makeSide({ side: "c", base: `http://localhost:${PORTS.alone}`, fx, run: Date.now().toString(36) })
        S.orderOfCart = async (cart) => (await db.query(`select order_id from order_cart where cart_id = $1 and deleted_at is null`, [cart])).rows[0]?.order_id
        S.pcOfCart = async (cart) => (await db.query(`select payment_collection_id from cart_payment_collection where cart_id = $1 and deleted_at is null order by created_at desc`, [cart])).rows[0]?.payment_collection_id
        let phase = ""
        for (const item of story()) {
          if (item.phase) { phase = item.phase; continue }
          if (item.checkpoint) { await sleep(2000); continue }
          const rs = asList(await item.run(S))
          for (const r of rs) {
            const missing = needsMedusa(r)
            if (missing) R.data.needsMedusa.push({ method: r.method, path: r.path, where: "Rust sám" })
            const kind = missing ? (isStudio(r.method, r.path) ? "studio" : "needs-medusa") : r.status >= 500 || r.status === 0 ? "error" : "ok"
            R.data.alone.steps.push({ phase, name: item.name, kind, status: r.status, route: routeKey(r.method, r.path), msg: kind === "ok" ? "" : JSON.stringify(r.body).slice(0, 200) })
            console.log(`    ${kind === "ok" ? "✓" : kind === "error" ? "✗" : "○"} ${item.name.padEnd(46)} ${r.status}${kind !== "ok" ? `  ${JSON.stringify(r.body).slice(0, 120)}` : ""}`)
          }
        }
        // Joby z Rustu (co v Rustu není, hlásí „běží v Meduse“).
        for (const j of jobList()) {
          const t = await run(`alone-job-${j.name}`, exe, ["job", j.name], { cwd: rsRoot, timeout: 180_000, env: { ...rustEnv("c", DB.alone, PORTS.alone), STOREFRONT_PUBLIC_URL: `http://127.0.0.1:${PORTS.mock}/c/ext/obchod.test`, RUST_LOG: "backend_rs=warn" } })
          const missing = /v Rustu zatím není/.test(t.log)
          if (missing) R.data.needsMedusa.push({ method: "JOB", path: j.name, where: "Rust sám" })
          R.data.alone.jobs.push({ name: j.name, kind: missing ? (/newsletter/.test(j.name) ? "studio" : "needs-medusa") : t.code === 0 ? "ok" : "error", err: t.code === 0 ? "" : t.log.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300) })
        }
      } finally {
        await db.end()
      }
      const st = R.data.alone.steps
      const n = (k) => st.filter((s) => s.kind === k).length
      step(`požadavků příběhu: ${st.length}, bez Medusy prošlo ${n("ok")}`, n("needs-medusa") === 0 && n("error") === 0,
        `chybí Medusa ${n("needs-medusa")} (404/503/502), jiná chyba 5xx ${n("error")}, přesunuto do Studia ${n("studio")}`)
      const jn = (k) => R.data.alone.jobs.filter((s) => s.kind === k).length
      step(`joby: ${jn("ok")}/${R.data.alone.jobs.length} doběhly v Rustu`, jn("error") === 0, `jen v Meduse ${jn("needs-medusa")}, chyba ${jn("error")}`)
      step(`příběh dokončen bez Medusy`, n("needs-medusa") === 0, n("needs-medusa") ? "ne — viz „Routy, které pořád potřebují Medusu“" : "ano")
      out.push(aloneDetails(R.data.alone))
    }

    await stop(rust) // storefront i admin si pustí Rust s vlastním nastavením
    if (phases.includes("storefront")) {
      const { storefrontPhase } = await import("./storefront.mjs")
      out.push(...(await storefrontPhase(R)))
    }

    if (phases.includes("crawl")) {
      const step = R.section("3c. Admin /app přes Rust bez Medusy (admin-crawl.mjs)")
      // Admin (soubory /app) bez Medusy není — vydá je mock z Medusy se zapnutým adminem nad
      // její vlastní kopií (jen GET souborů, do databáze Rustu nesahá).
      await stop(rust)
      const medusa = await startMedusa("crawl-medusa-admin", "a", DB.medusa, PORTS.medusa, { admin: true })
      setAdminOrigin(`http://localhost:${PORTS.medusa}`)
      rust = await startRust("crawl-rust", "c", DB.alone, PORTS.alone, { MEDUSA_URL: `http://127.0.0.1:${PORTS.mock}/__nomedusa`, ENGINE_PROXY_LOG: path.join(outDir, "proxy-crawl.jsonl") })
      try {
        fs.rmSync(path.join(outDir, "proxy-crawl.jsonl"), { force: true })
        nomedusa.length = 0
        const pwDir = path.join(rsRoot, "..", "storefront", "node_modules", "playwright")
        // Zahřátí: vývojový admin (Vite) při prvním načtení překládá stovky modulů — přes Rust
        // a mock to trvá déle než 30 s, které má admin-crawl na první stránku.
        {
          const { chromium } = createRequire(path.join(pwDir, "package.json"))(pwDir)
          const browser = await chromium.launch({ headless: true })
          const page = await browser.newPage()
          const t0 = Date.now()
          await page.goto(`http://localhost:${PORTS.alone}/app/login`, { timeout: 600_000 }).catch(() => {})
          await page.waitForSelector("input[name=email]", { timeout: 600_000 }).catch(() => {})
          console.log(`   admin zahřátý za ${Math.round((Date.now() - t0) / 1000)} s`)
          await browser.close()
        }
        const t = await run("crawl", process.execPath, [path.join(tools, "admin-crawl.mjs"), `--base=http://localhost:${PORTS.alone}`], {
          cwd: rsRoot, timeout: 40 * 60_000, env: { PLAYWRIGHT_DIR: fs.existsSync(pwDir) ? pwDir : undefined },
        })
        const pages = /hotovo: (\d+) stránek, (\d+) volání API/.exec(t.log)
        const api = nomedusa.filter((x) => !x.path.startsWith("/app"))
        for (const x of api) R.data.needsMedusa.push({ method: x.method, path: x.path, where: "admin" })
        const by = {}
        const studio = {}
        for (const x of api) {
          const k = routeKey(x.method, x.path)
          const m = isStudio(x.method, x.path) ? studio : by
          m[k] = (m[k] ?? 0) + 1
        }
        const failedN = Object.values(by).reduce((s, n) => s + n, 0)
        R.data.alone.crawl = { ok: t.code === 0, pages: pages ? Number(pages[1]) : 0, calls: pages ? Number(pages[2]) : 0, failed: by, studio, log: t.code === 0 ? "" : t.log.slice(-1500) }
        step(`admin prošel: ${pages ? `${pages[1]} stránek, ${pages[2]} volání API` : "nedoběhl"}`, t.code === 0, t.code === 0 ? "" : t.log.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 300))
        step(`požadavků adminu, které bez Medusy selžou: ${failedN} (${Object.keys(by).length} rout)`, failedN === 0, `soubory /app vydává mock (přesunuto do Studia)${Object.keys(studio).length ? `; přesunuto do Studia: ${api.length - failedN} požadavků na ${Object.keys(studio).length} routách` : ""}`)
        out.push(crawlDetails(R.data.alone.crawl))
      } finally {
        setAdminOrigin(null)
        await stop(medusa)
      }
    }
  } finally {
    await stop(rust)
  }
  return out
}

const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").replace(/`/g, "'")
const aloneDetails = (a) => {
  const L = ["## Rust sám — podrobně", "", "| | Fáze | Krok | Routa | Stav | Odpověď |", "|---|---|---|---|---|---|"]
  for (const s of a.steps) if (s.kind !== "ok") L.push(`| ${s.kind === "error" ? "✗" : s.kind === "studio" ? "→" : "○"} | ${esc(s.phase)} | ${esc(s.name)} | \`${esc(s.route)}\` | ${s.status} | ${esc(s.msg)} |`)
  L.push(`| ✓ | | ostatních ${a.steps.filter((s) => s.kind === "ok").length} požadavků prošlo | | | |`)
  L.push("", "| | Job | Výsledek |", "|---|---|---|")
  for (const j of a.jobs) L.push(`| ${j.kind === "ok" ? "✓" : j.kind === "error" ? "✗" : j.kind === "studio" ? "→" : "○"} | ${j.name} | ${j.kind === "studio" ? "přesunuto do Studia" : j.kind === "needs-medusa" ? "jen v Meduse" : esc(j.err) || "ok"} |`)
  return L.join("\n")
}
const crawlDetails = (c) => {
  const L = ["## Admin bez Medusy — požadavky, které selžou", ""]
  const rows = Object.entries(c.failed).sort()
  if (!rows.length) L.push("Žádné.")
  else {
    L.push("| Routa | Kolikrát |", "|---|---|")
    for (const [k, n] of rows) L.push(`| \`${esc(k)}\` | ${n} |`)
  }
  const st = Object.entries(c.studio ?? {}).sort()
  if (st.length) {
    L.push("", "Přesunuto do Studia (není selhání):", "", "| Routa | Kolikrát |", "|---|---|")
    for (const [k, n] of st) L.push(`| \`${esc(k)}\` | ${n} |`)
  }
  if (c.log) L.push("", "```", c.log, "```")
  return L.join("\n")
}
