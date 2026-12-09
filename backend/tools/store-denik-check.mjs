#!/usr/bin/env node
// Provozní deník `/store/*` (`zapisovacProvozu`): Medusa (A) vs Rust (B).
//
//   node tools/store-denik-check.mjs [--a=http://localhost:9316] [--b=http://localhost:9306]
//        [--db=postgres://…/eshop_admin4_test]
//
// Medusa zapisuje do `activity_event` každý zápis obchodu (POST/DELETE…) a každé čtení,
// které skončilo 5xx — i košík, pokladnu a zákazníky. Rust to dělá middlewarem na celém
// `/store/*` (`store::orders::denik::zapisovac_obchod`). Sada pošle stejnou řadu požadavků
// obchodu oběma stranám (košík, položky, chyby 404/401, registrace a účet zákazníka)
// a porovná nové řádky deníku: druh, akce, stav, kdo, popis a detail (cesta, metoda,
// přečištěné tělo, chyba). Id a e-maily se nahradí zástupci podle pořadí výskytu.
// Obě strany musí sdílet tutéž databázi (kopie `…_test`).
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=") ?? d
const A = arg("a", "http://localhost:9316")
const B = arg("b", "http://localhost:9306")
const DB = arg("db", "postgres://eshop:eshop-local@127.0.0.1:55432/eshop_admin4_test")
if (!/_(test|checkout)$/.test(new URL(DB).pathname)) throw new Error("Jen nad kopií databáze (…_test).")

const pgRoots = [path.resolve(here, "../../backend/node_modules/.pnpm"), path.resolve(here, "../../../../ValeEcom-v2/backend/node_modules/.pnpm")]
const pgRoot = pgRoots.find((r) => fs.existsSync(r))
const pgDir = fs.readdirSync(pgRoot).filter((d) => /^pg@\d/.test(d)).sort().pop()
const { Client } = createRequire(path.join(pgRoot, pgDir, "node_modules/pg/package.json"))("pg")
const db = new Client({ connectionString: DB })
await db.connect()
const q = async (sql, p = []) => (await db.query(sql, p)).rows
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const adminToken = (await (await fetch(`${A}/auth/user/emailpass`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@localhost.test", password: "local-admin-123" }),
})).json()).token
const adm = async (method, p) => (await fetch(A + p, { method, headers: { authorization: `Bearer ${adminToken}` } })).json()
const keys = (await adm("GET", "/admin/api-keys?type=publishable")).api_keys
const PK = (keys.find((k) => k.title === "Webshop") ?? keys[0]).token
const region = (await adm("GET", "/admin/regions?limit=50&fields=id,currency_code")).regions.find((r) => r.currency_code === "czk")
const variant = (
  await q(`select v.id from product_variant v join product p on p.id = v.product_id
           join product_variant_price_set vps on vps.variant_id = v.id and vps.deleted_at is null
           where p.status = 'published' and p.deleted_at is null and v.deleted_at is null and v.manage_inventory = false
             and coalesce(p.metadata->>'made_to_order','') = '' and p.is_giftcard = false
           order by v.id limit 1`)
)[0]?.id

const call = async (base, method, p, { body, token } = {}) => {
  const h = { "x-publishable-api-key": PK }
  if (body !== undefined) h["content-type"] = "application/json"
  if (token) h.authorization = `Bearer ${token}`
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  const t = await r.text()
  let j
  try { j = JSON.parse(t) } catch { j = t }
  return { status: r.status, engine: r.headers.get("x-engine"), body: j }
}

/** Celá řada požadavků jedné strany; vrátí, kdo na co odpověděl. */
async function run(base, tag) {
  const engines = []
  const go = async (...a) => {
    const r = await call(base, ...a)
    engines.push(`${a[0]} ${a[1].replace(/_[0-9A-Z]{26}/g, "_…")} ${r.status} ${r.engine}`)
    return r
  }
  const email = `denik-${tag}@obchod.test`
  const cart = (await go("POST", "/store/carts", { body: { region_id: region.id } })).body.cart
  await go("POST", `/store/carts/${cart.id}`, { body: { email, metadata: { poznamka: "deník" } } })
  const withItem = await go("POST", `/store/carts/${cart.id}/line-items`, { body: { variant_id: variant, quantity: 1 } })
  const line = withItem.body?.cart?.items?.[0]?.id
  if (line) {
    await go("POST", `/store/carts/${cart.id}/line-items/${line}`, { body: { quantity: 2 } })
    await go("DELETE", `/store/carts/${cart.id}/line-items/${line}`)
  }
  await go("POST", "/store/carts/cart_01AAAAAAAAAAAAAAAAAAAAAAAA/line-items", { body: { variant_id: variant, quantity: 1 } })
  await go("POST", `/store/carts/${cart.id}/promotions`, { body: { promo_codes: ["NENI-TAKOVY-KOD"] } })
  await go("POST", "/store/customers/me", { body: { first_name: "Bez přihlášení" } })
  // Registrace: token bez zákazníka → `POST /store/customers` („nepřihlášený“), pak účet.
  const password = "Heslo-123456"
  const reg = await fetch(`${base}/auth/customer/emailpass/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  }).then((r) => r.json())
  await go("POST", "/store/customers", { body: { email, first_name: "Deník", last_name: tag }, token: reg.token })
  const login = await fetch(`${base}/auth/customer/emailpass`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  }).then((r) => r.json())
  await go("POST", "/store/customers/me", { body: { first_name: "Přihlášená" }, token: login.token })
  await go("POST", `/store/carts/${cart.id}/customer`, { token: login.token })
  return { engines, cart: cart.id, email }
}

/** Nové řádky deníku obchodu od `since`, normalizované. */
async function rows(since, email, cart) {
  const list = await q(
    `select kind, action, status, actor, summary, detail from activity_event
     where created_at > $1 and action ~ '^[A-Z]+ /store/' order by created_at, id`,
    [since],
  )
  const map = new Map()
  const tok = (m) => {
    if (!map.has(m)) map.set(m, `<${m.split("_")[0]}#${map.size}>`)
    return map.get(m)
  }
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm)
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]))
    if (typeof v === "string")
      return v.split(email).join("<email>").replace(/\b[a-z]+(_[a-z]+)?_[0-9A-Z]{26}\b/g, tok).replace(/denik-[ab]\b/g, "<tag>")
    return v
  }
  return list.map((r) => JSON.stringify(norm(r)))
}

let ok = true
const out = {}
for (const [side, base] of [["A", A], ["B", B]]) {
  const since = (await q("select now() as t"))[0].t
  await sleep(50)
  const tag = `${side.toLowerCase()}${Date.now().toString(36)}`
  const r = await run(base, tag)
  await sleep(1500)
  out[side] = { ...r, rows: (await rows(since, r.email, r.cart)).map((x) => x.split(tag).join("<tag>")) }
  // Úklid: zákazník z registrace (košík zůstane jako opuštěný v kopii DB).
  const cus = await q("select id from customer where email = $1 and deleted_at is null", [r.email])
  for (const c of cus) await adm("DELETE", `/admin/customers/${c.id}`)
}

console.log("B odpovídal:")
for (const e of out.B.engines) console.log(`  ${e}`)
const n = Math.max(out.A.rows.length, out.B.rows.length)
let same = 0
for (let i = 0; i < n; i++) {
  const a = out.A.rows[i]
  const b = out.B.rows[i]
  const eq = a === b
  if (eq) same++
  else ok = false
  const akce = JSON.parse(a ?? b).action
  console.log(`${eq ? "✓" : "✗"} ${akce}`)
  if (!eq) console.log(`    A: ${a}\n    B: ${b}`)
}
const rustAnswered = out.B.engines.filter((e) => e.endsWith(" rust")).length
console.log(`\nDeník obchodu: ${same}/${n} řádků shodně (Rust odpověděl na ${rustAnswered}/${out.B.engines.length} požadavků)`)
await db.end()
process.exit(ok && n > 0 ? 0 : 1)
