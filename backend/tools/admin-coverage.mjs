#!/usr/bin/env node
// Souhrn záznamu pokrytí (ENGINE_PROXY_LOG) pro admin: routy, kolikrát, čtení/zápis,
// standardní Medusa vs vlastní (backend/src/api/admin/**), kdo odpověděl.
//
//   node tools/admin-coverage.mjs <log.jsonl>... [--save=tools/admin-pokryti.json] [--md]
//
// --save zapíše odlišné požadavky (metoda + cesta s parametry + počet) — vstup pro admin-check.mjs.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const files = process.argv.slice(2).filter((a) => !a.startsWith("--"))
const save = process.argv.find((a) => a.startsWith("--save="))?.slice(7)
const lines = files
  .flatMap((f) => fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)))
  // Jedna routa Medusy `/admin/layouts/:zone/configuration` (zóna není id).
  .map((l) => ({ ...l, route: l.route.replace(/^\/admin\/layouts\/(?!configurations)[^/]+\/configuration$/, "/admin/layouts/:zone/configuration") }))

// Vlastní routy projektu: backend/src/api/admin/**/route.ts → vzor s :id.
const apiDir = path.resolve(here, "../../backend/src/api/admin")
const custom = []
;(function walk(d, rel) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(path.join(d, e.name), `${rel}/${e.name}`)
    else if (e.name === "route.ts") {
      const src = fs.readFileSync(path.join(d, e.name), "utf8")
      const methods = [...src.matchAll(/export\s+(?:const|async function|function)\s+(GET|POST|DELETE|PUT|PATCH)\b/g)].map((m) => m[1])
      custom.push({ pattern: `/admin${rel}`.replace(/\[[^\]]+\]/g, ":id"), methods })
    }
  }
})(apiDir, "")
const isCustom = (route) => custom.some((c) => c.pattern === route)

const routes = new Map()
for (const l of lines) {
  if (!/^\/(admin|auth)\//.test(l.route)) continue
  const k = `${l.method} ${l.route}`
  const r = routes.get(k) ?? { method: l.method, route: l.route, n: 0, status: {}, engines: {}, ms: 0 }
  r.n++
  r.ms += l.ms
  r.status[l.status] = (r.status[l.status] ?? 0) + 1
  r.engines[l.engine] = (r.engines[l.engine] ?? 0) + 1
  routes.set(k, r)
}
const all = [...routes.values()].sort((a, b) => b.n - a.n || a.route.localeCompare(b.route))
const kind = (r) => (r.route.startsWith("/auth/") ? "auth" : isCustom(r.route) ? "vlastní" : "Medusa")
const rw = (r) => (r.method === "GET" ? "čtení" : "zápis")
const count = (f) => all.filter(f).length
const calls = (f) => all.filter(f).reduce((a, r) => a + r.n, 0)
console.log(
  `požadavků ${calls(() => true)}, odlišných rout ${all.length} (čtení ${count((r) => r.method === "GET")}, zápis ${count((r) => r.method !== "GET")}); ` +
    `Medusa ${count((r) => kind(r) === "Medusa")} rout / ${calls((r) => kind(r) === "Medusa")} volání, ` +
    `vlastní ${count((r) => kind(r) === "vlastní")} / ${calls((r) => kind(r) === "vlastní")}, auth ${count((r) => kind(r) === "auth")}; ` +
    `vlastních rout v kódu ${custom.length} (GET ${custom.filter((c) => c.methods.includes("GET")).length})`,
)
if (process.argv.includes("--md")) {
  // --now=<log>: kdo dnes odpovídá na tutéž routu (záznam z procházky přes aktuální Rust).
  const nowFile = process.argv.find((a) => a.startsWith("--now="))?.slice(6)
  const now = new Map()
  if (nowFile) {
    for (const l of fs.readFileSync(nowFile, "utf8").trim().split("\n").filter(Boolean).map((x) => JSON.parse(x))) {
      const route = l.route.replace(/^\/admin\/layouts\/(?!configurations)[^/]+\/configuration$/, "/admin/layouts/:zone/configuration")
      const k = `${l.method} ${route}`
      const e = now.get(k) ?? { rust: 0, medusa: 0 }
      e[l.engine === "rust" ? "rust" : "medusa"]++
      now.set(k, e)
    }
  }
  const nowCol = (r) => {
    const e = now.get(`${r.method} ${r.route}`)
    if (!e) return "–"
    if (!e.medusa) return "Rust"
    if (!e.rust) return "Medusa"
    return `Rust ${e.rust} / Medusa ${e.medusa}`
  }
  console.log(`\n| # | Metoda | Routa | Volání | Typ | Druh | Stavy |${nowFile ? " Teď odpovídá |" : ""}\n|---|---|---|---|---|---|---|${nowFile ? "---|" : ""}`)
  all.forEach((r, i) =>
    console.log(
      `| ${i + 1} | ${r.method} | \`${r.route}\` | ${r.n} | ${rw(r)} | ${kind(r)} | ${Object.entries(r.status)
        .map(([s, n]) => `${s}×${n}`)
        .join(" ")} |${nowFile ? ` ${nowCol(r)} |` : ""}`,
    ),
  )
} else {
  for (const r of all) console.log(String(r.n).padStart(5), r.method.padEnd(6), r.route, kind(r), JSON.stringify(r.status), Object.keys(r.engines).join(","))
}
if (save) {
  const reqs = new Map()
  for (const l of lines) {
    if (!/^\/(admin|auth)\//.test(l.route)) continue
    const k = `${l.method} ${l.path}`
    const r = reqs.get(k) ?? { method: l.method, route: l.route, path: l.path, n: 0, custom: isCustom(l.route) }
    r.n++
    reqs.set(k, r)
  }
  const out = [...reqs.values()].sort((a, b) => a.route.localeCompare(b.route) || a.path.localeCompare(b.path))
  fs.writeFileSync(save, JSON.stringify(out, null, 1) + "\n")
  console.log(`uloženo ${reqs.size} odlišných požadavků → ${save}`)
}
