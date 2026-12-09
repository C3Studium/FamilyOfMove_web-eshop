// Zkušební volání obou backendů vedle sebe: Medusa (A) a Rust (B).
//
//   node backend-rs/tools/smoke.mjs                       # A=:9000, B=:9300
//   node backend-rs/tools/smoke.mjs --a=http://localhost:9000 --b=http://localhost:9300
//
// Ukáže, kdo odpověděl (hlavička x-engine), stav, a jestli jsou těla stejná.
// Jen GET požadavky, nic nezapisuje. Klíč (publishable) si vezme z Medusy přes admin
// účet z backend/.env (MEDUSA_ADMIN_EMAIL / MEDUSA_ADMIN_PASSWORD).

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || "").split("=").slice(1).join("=") || d
const A = arg("a", "http://localhost:9000")
const B = arg("b", "http://localhost:9300")
const env = Object.fromEntries(
  fs.readFileSync(path.join(repo, "backend/.env"), "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"(.*)"$/, "$1")]),
)

let PK = arg("key", process.env.PUBLISHABLE_KEY || "")
if (!PK) {
  const { token } = await (await fetch(`${A}/auth/user/emailpass`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: env.MEDUSA_ADMIN_EMAIL || "admin@localhost.test", password: env.MEDUSA_ADMIN_PASSWORD || "local-admin-123" }),
  })).json()
  const keys = (await (await fetch(`${A}/admin/api-keys?type=publishable`, { headers: { authorization: `Bearer ${token}` } })).json()).api_keys
  PK = (keys.find((k) => k.title === "Webshop") ?? keys[0]).token
}

// Pole, jejichž pořadí Medusa nezaručuje (dotaz bez ORDER BY) — stejně jako v engine-diff/diff.mjs.
const UNORDERED = new Set(["countries", "payment_providers"])
const norm = (v, key = "") => {
  if (Array.isArray(v)) {
    const out = v.map((x) => norm(x))
    return UNORDERED.has(key) ? out.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : out
  }
  return v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k], k)])) : v
}
const call = async (base, p, key) => {
  const t = performance.now()
  try {
    const r = await fetch(base + p, { headers: key ? { "x-publishable-api-key": key } : {} })
    const text = await r.text()
    let body; try { body = JSON.parse(text) } catch { body = text }
    return { status: r.status, engine: r.headers.get("x-engine") ?? "medusa", ms: performance.now() - t, body }
  } catch (e) {
    return { status: "—", engine: "nedostupný", ms: 0, body: String(e.cause?.code ?? e) }
  }
}

const cases = [
  ["/health", null],
  ["/store/regions", PK],
  ["/store/regions?fields=id,name", PK],
  ["/store/regions?order=-name&limit=1", PK],
  ["/store/regions?fields=*payment_providers,id", PK],
  ["/store/regions/reg_neexistuje", PK],
  ["/store/regions?nesmysl=1", PK],
  ["/store/regions", null],
  ["/store/regions", "pk_neplatny"],
  ["/store/products?limit=2&fields=id,handle", PK], // Rust ještě neumí → přepošle Meduse
]

let same = 0
console.log(`A=${A}  B=${B}\n`)
for (const [p, key] of cases) {
  const [a, b] = await Promise.all([call(A, p, key), call(B, p, key)])
  const eq = a.status === b.status && JSON.stringify(norm(a.body)) === JSON.stringify(norm(b.body))
  if (eq) same++
  const k = key === PK ? "" : key ? " [špatný klíč]" : " [bez klíče]"
  console.log(`${eq ? "✓" : "✗"} ${(p + k).padEnd(58)} A ${a.status} ${a.ms.toFixed(0).padStart(4)} ms | B ${b.status} ${b.ms.toFixed(0).padStart(4)} ms ${b.engine}`)
  if (!eq) console.log(`    A: ${JSON.stringify(a.body).slice(0, 160)}\n    B: ${JSON.stringify(b.body).slice(0, 160)}`)
}
console.log(`\n${same}/${cases.length} shodných`)
process.exit(same === cases.length ? 0 : 1)
