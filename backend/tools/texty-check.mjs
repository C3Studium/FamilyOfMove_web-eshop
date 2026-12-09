// Texty obchodu a právní údaje: Medusa (A) a Rust (B) nad stejnou databází.
//
//   node backend-rs/tools/texty-check.mjs --b=http://localhost:9305
//
// Routy: GET /store/texty, /store/legal/facts, /store/legal/shipping-prices.
// Fáze: 1) nastavení obchodu, jak je; 2) dočasně uložené texty, vypnuté věty, právní údaje
// a doběrečné (přímo v `store.metadata`, po fázi se vrátí přesně původní hodnota);
// 3) poškozené hodnoty (každý klíč se čte zvlášť); 4) dočasná volba dopravy RSTEXTY
// s cenou podle regionu, sazbou „zdarma od“ a počítanou cenou (admin API, pak smazaná).
// Porovnává se stav, tělo (bez `generated_at`), Cache-Control a že odpověděl Rust.

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || "").split("=").slice(1).join("=") || d
const A = arg("a", "http://localhost:9000")
const B = arg("b", "http://localhost:9305")
for (const u of [A, B]) if (!/localhost|127\.0\.0\.1/.test(u)) throw new Error(`Jen lokálně: ${u}`)

const readEnv = (f) =>
  fs.existsSync(f)
    ? Object.fromEntries(fs.readFileSync(f, "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"(.*)"$/, "$1")]))
    : {}
const env = { ...readEnv(path.join(repo, "backend/.env")), ...readEnv(path.join(repo, "backend-rs/.env")) }
const pgRoots = [path.join(repo, "backend/node_modules/.pnpm"), path.resolve(repo, "../../ValeEcom-v2/backend/node_modules/.pnpm")]
const pgRoot = pgRoots.find((r) => fs.existsSync(r))
const pgDir = fs.readdirSync(pgRoot).filter((d) => /^pg@\d/.test(d)).sort().pop()
const { Client } = createRequire(path.join(pgRoot, pgDir, "node_modules/pg/package.json"))("pg")
const db = new Client({ connectionString: env.DATABASE_URL })
await db.connect()
const q = async (sql, params = []) => (await db.query(sql, params)).rows

const token = (await (await fetch(`${A}/auth/user/emailpass`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@localhost.test", password: "local-admin-123" }),
})).json()).token
const adm = async (method, p, body) => {
  const r = await fetch(A + p, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
  const t = await r.text()
  if (r.status >= 400) throw new Error(`admin ${method} ${p} → ${r.status} ${t.slice(0, 300)}`)
  return JSON.parse(t)
}
const keys = (await adm("GET", "/admin/api-keys?type=publishable")).api_keys
const PK = (keys.find((k) => k.title === "Webshop") ?? keys[0]).token

const get = async (base, p, pk = true) => {
  const r = await fetch(base + p, { headers: pk ? { "x-publishable-api-key": PK } : {} })
  const text = await r.text()
  let body; try { body = JSON.parse(text) } catch { body = text }
  if (body && typeof body === "object" && "generated_at" in body) body.generated_at = typeof body.generated_at
  return { status: r.status, body, cache: r.headers.get("cache-control"), engine: r.headers.get("x-engine") }
}

let ok = 0, total = 0
const fails = []
const check = async (phase, p, { pk = true } = {}) => {
  const [a, b] = await Promise.all([get(A, p, pk), get(B, p, pk)])
  total++
  const same = a.status === b.status && JSON.stringify(a.body) === JSON.stringify(b.body) && a.cache === b.cache
  const rust = !pk || b.engine === "rust"
  if (same && rust) ok++
  else fails.push(`${phase} ${p}`)
  console.log(`${same && rust ? "✓" : "✗"} ${phase.padEnd(28)} ${p.padEnd(34)} A ${a.status} | B ${b.status} ${b.engine ?? ""}${a.cache !== b.cache ? `  cache ${a.cache} ≠ ${b.cache}` : ""}`)
  if (!same) {
    const diff = (x, y, at) => {
      if (JSON.stringify(x) === JSON.stringify(y)) return null
      if (x && y && typeof x === "object" && typeof y === "object") {
        for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
          const d = diff(x[k], y[k], `${at}.${k}`)
          if (d) return d
        }
        if (Array.isArray(x) || Array.isArray(y)) return `${at}: pořadí/délka`
        return `${at}: pořadí klíčů ${Object.keys(x).slice(0, 5)} ≠ ${Object.keys(y).slice(0, 5)}`
      }
      return `${at}: A=${JSON.stringify(x)?.slice(0, 200)}  B=${JSON.stringify(y)?.slice(0, 200)}`
    }
    console.log(`    ${diff(a.body, b.body, "")}`)
  }
}
const ROUTES = ["/store/texty", "/store/legal/facts", "/store/legal/shipping-prices"]
const all = async (phase) => { for (const r of ROUTES) await check(phase, r) }

const [store] = await q("select id, metadata from store where deleted_at is null order by created_at asc limit 1")
const original = store.metadata
const setSettings = (ms) => q("update store set metadata = $2 where id = $1", [store.id, { ...(original ?? {}), merchant_settings: ms }])
const RUN = Date.now()
let option = null
try {
  // 1) jak je
  await all("nastavení jak je")
  for (const r of ROUTES) await check("bez publikovatelného klíče", r, { pk: false })

  // 2) uložené texty, vypnuté věty, právní údaje, doběrečné
  const textKeys = Object.keys((await get(A, "/store/texty")).body.texty)
  await setSettings({
    shop_texts: { [textKeys[0]]: "  Vlastní věta {{dny}}  ", [textKeys[1]]: "", [textKeys[2]]: 42, neznamy_klic: "x" },
    shop_texts_off: { [textKeys[3]]: true, [textKeys[4]]: false, [textKeys[5]]: "ano" },
    legal_facts: { "seller.name": "  Jana Testová ", "bank.account": "123456789/0100", "seller.ico": "", "voucher.validity": "12 měsíců od nákupu", "vat.status": null, "x.y": "z" },
    legal_facts_updated_at: "2026-12-01T10:00:00.000Z",
    dobirka_fee_czk: 49,
  })
  await all("uložené hodnoty")

  // 3) poškozené hodnoty: celý klíč neplatný → výchozí, ostatní platí
  await setSettings({ shop_texts: "nesmysl", shop_texts_off: [1], legal_facts: { "seller.name": 5 }, legal_facts_updated_at: "včera", dobirka_fee_czk: 99999 })
  await all("poškozené hodnoty")
  await setSettings({ legal_facts: { "course.payment": "   " }, legal_facts_updated_at: "" })
  await all("prázdné údaje")
  await q("update store set metadata = $2 where id = $1", [store.id, original])

  // 4) ceník dopravy s dočasnou volbou
  const profile = (await q("select id from shipping_profile where deleted_at is null order by created_at limit 1"))[0].id
  const zone = (await q(`select sz.id from service_zone sz join geo_zone g on g.service_zone_id = sz.id and g.deleted_at is null
                          where sz.deleted_at is null and g.country_code = 'cz' order by sz.created_at limit 1`))[0].id
  const cz = (await q("select r.id from region r join region_country c on c.region_id = r.id where c.iso_2 = 'cz' and r.deleted_at is null"))[0].id
  option = (await adm("POST", "/admin/shipping-options", {
    name: `  RSTEXTY Kurýr ${RUN} `, service_zone_id: zone, shipping_profile_id: profile, provider_id: "ceska-posta-fulfillment_balikovna",
    price_type: "flat", type: { label: "Kurýr", description: "Test", code: `rstexty-${RUN}` }, data: { id: "cp-address", service_code: "DR" },
    prices: [
      { currency_code: "czk", amount: 159 },
      { region_id: cz, amount: 149 },
      { currency_code: "czk", amount: 0, rules: [{ attribute: "item_total", operator: "gte", value: 1500 }] },
      { currency_code: "czk", amount: 79, rules: [{ attribute: "item_total", operator: "gt", value: 800 }] },
    ],
    rules: [{ attribute: "enabled_in_store", operator: "eq", value: "true" }, { attribute: "is_return", operator: "eq", value: "false" }],
  })).shipping_option.id
  await check("dočasná volba dopravy", "/store/legal/shipping-prices")
  await adm("POST", `/admin/shipping-options/${option}`, { rules: [{ attribute: "enabled_in_store", operator: "eq", value: "false" }, { attribute: "is_return", operator: "eq", value: "false" }] })
  await check("volba skrytá z obchodu", "/store/legal/shipping-prices")
} finally {
  await q("update store set metadata = $2 where id = $1", [store.id, original])
  if (option) await adm("DELETE", `/admin/shipping-options/${option}`).catch((e) => console.log(`úklid: ${e.message}`))
  await db.end()
}
console.log(`\n${ok}/${total} shodných${fails.length ? `\nrozdíly: ${fails.join(" | ")}` : ""}`)
process.exit(ok === total ? 0 : 1)
