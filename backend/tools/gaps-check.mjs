#!/usr/bin/env node
// Mezery z celého testu 1:1 (díl „gaps“): Medusa (A) vs Rust (B) nad kopií databáze
// s mockem služeb — routy, které zapisují nebo volají ComGate, a proto nejdou pustit proti
// sdílené Meduse :9000.
//
//   node backend-rs/tools/checkout-db.mjs --to=eshop_gaps_test
//   node backend-rs/tools/checkout-stack.mjs --medusa-port=9371 --mock-port=9373 \
//        --db=postgres://eshop:eshop-local@127.0.0.1:55432/eshop_gaps_test
//   # Rust :9374 nad eshop_gaps_test s proměnnými, které stack vypíše (`Rust: …`)
//   node backend-rs/tools/gaps-check.mjs [--a=http://localhost:9371] [--b=http://localhost:9374]
//        [--mock=http://127.0.0.1:9373] [--db=postgres://…/eshop_gaps_test] [--verbose]
//
// 1. GET /store/products/:id/production-profile — profily zapnuté / vypnuté / dva u výrobku,
//    výjimky variant (i smazané), smazaný výrobek; data se založí přímo v kopii a smažou.
// 2. POST /store/consent-log — platné i neplatné záznamy (typy jako `Number()` v JS, čas
//    z prohlížeče jen ±10 min, typ obsahu, neplatný JSON, bez klíče), strop 30/h podle
//    `X-Forwarded-For`; srovná odpovědi, nové řádky `consent_record` a provozní deník
//    (`activity_event`).
// 3. GET /store/comgate/methods — mock ComGate: přečištění metod, paměť 5 min (i to, že
//    prázdný seznam a chyby se nepamatují), 204, 5xx, neplatný JSON, výchozí měna/země/jazyk,
//    cena a prohlížeč v dotazu; srovná odpovědi, `Cache-Control` i volání mocku.
// 4. GET /auth/mfa/factors (bez faktoru, s faktory v kopii, smazaný, bez přihlášení)
//    a GET /cloud/auth.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=") ?? d
const A = arg("a", "http://localhost:9371")
const B = arg("b", "http://localhost:9374")
const MOCK = arg("mock", "http://127.0.0.1:9373")
const DB = arg("db", "postgres://eshop:eshop-local@127.0.0.1:55432/eshop_gaps_test")
const VERBOSE = process.argv.includes("--verbose")
if (!/_(test|checkout)$/.test(new URL(DB).pathname)) throw new Error("Jen nad kopií databáze (…_test).")
for (const u of [A, B, MOCK]) if (!/localhost|127\.0\.0\.1/.test(u)) throw new Error(`Jen lokálně: ${u}`)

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
const adm = async (p) => (await fetch(A + p, { headers: { authorization: `Bearer ${adminToken}` } })).json()
const keys = (await adm("/admin/api-keys?type=publishable")).api_keys
const PK = (keys.find((k) => k.title === "Webshop") ?? keys[0]).token

const call = async (base, method, p, { body, raw, type, pk = true, headers = {} } = {}) => {
  const h = { ...headers }
  if (pk) h["x-publishable-api-key"] = PK
  let payload
  if (raw !== undefined) {
    payload = raw
    if (type) h["content-type"] = type
  } else if (body !== undefined) {
    payload = JSON.stringify(body)
    h["content-type"] = type ?? "application/json"
  }
  const r = await fetch(base + p, { method, headers: h, body: payload })
  const t = await r.text()
  let j
  try { j = t === "" ? "" : JSON.parse(t) } catch { j = t }
  return { status: r.status, engine: r.headers.get("x-engine"), cache: r.headers.get("cache-control"), body: j }
}

// ── srovnání ─────────────────────────────────────────────────────────────────────────
const results = {}
const fails = []
const short = (v) => {
  const s = JSON.stringify(v)
  return s === undefined ? "undefined" : s.length > 160 ? s.slice(0, 157) + "…" : s
}
const check = (group, name, ok, info = "") => {
  const g = (results[group] ??= { ok: 0, total: 0 })
  g.total++
  if (ok) g.ok++
  else fails.push(`[${group}] ${name}: ${info}`)
  if (VERBOSE) console.log(`${ok ? "OK   " : "CHYBA"} [${group}] ${name}${ok ? "" : ` — ${info}`}`)
}
const same = (group, name, a, b) => {
  const ja = JSON.stringify(a), jb = JSON.stringify(b)
  let info = `A=${short(a)} B=${short(b)}`
  // U seznamů první rozdílná položka celá.
  if (ja !== jb && Array.isArray(a) && Array.isArray(b)) {
    const i = a.findIndex((x, k) => JSON.stringify(x) !== JSON.stringify(b[k]))
    if (i >= 0) info = `[${i}] A=${JSON.stringify(a[i])} B=${JSON.stringify(b[i])}`
    else info = `délka ${a.length} ≠ ${b.length}`
  }
  check(group, name, ja === jb, info)
}
const sameResponse = (group, name, a, b, { engine = true } = {}) => {
  same(group, name, { status: a.status, body: a.body }, { status: b.status, body: b.body })
  if (engine) check(group, `${name} (odpověděl Rust)`, b.engine === "rust", `x-engine=${b.engine}`)
}

const run = Date.now().toString(36)

// ── 1. profil zakázkové výroby ───────────────────────────────────────────────────────
{
  const G = "production-profile"
  const prods = await q(`select p.id, array_agg(v.id order by v.id) variants from product p join product_variant v on v.product_id = p.id and v.deleted_at is null
                          where p.deleted_at is null and not exists (select 1 from product_production_profile pp where pp.product_id = p.id)
                          group by p.id having count(v.id) >= 2 order by p.id limit 4`)
  const [p1, p2, p3, p4] = prods
  const pre = `gapstest${run}`
  const fixtures = [
    // p1: zapnutý profil + výjimky dvou variant, třetí výjimka smazaná
    [`insert into product_production_profile (id, product_id, enabled, specification_required, specification_prompt, production_time_min_days, production_time_max_days, default_deposit_percentage, contact_customer_after_order)
      values ($1, $2, true, false, 'Napište, jakou glazuru chcete', 7, 21, 40, false)`, [`${pre}_pp1`, p1.id]],
    [`insert into variant_production_profile (id, variant_id, deposit_percentage_override, production_time_min_days_override, production_time_max_days_override)
      values ($1, $2, 50, null, 30)`, [`${pre}_vp2`, p1.variants[1]]],
    [`insert into variant_production_profile (id, variant_id, deposit_percentage_override) values ($1, $2, 10)`, [`${pre}_vp1`, p1.variants[0]]],
    [`insert into variant_production_profile (id, variant_id, deposit_percentage_override, deleted_at) values ($1, $2, 45, now())`, [`${pre}_vp3`, p1.variants[0]]],
    // p2: vypnutý profil
    [`insert into product_production_profile (id, product_id, enabled) values ($1, $2, false)`, [`${pre}_pp2`, p2.id]],
    // p3: jen smazaný zapnutý profil → null
    [`insert into product_production_profile (id, product_id, enabled, deleted_at) values ($1, $2, true, now())`, [`${pre}_pp3`, p3.id]],
    // p4: smazaný profil (výchozí hodnoty sloupců) + zapnutý s výchozími
    [`insert into product_production_profile (id, product_id, enabled, deleted_at) values ($1, $2, false, now())`, [`${pre}_pp4a`, p4.id]],
    [`insert into product_production_profile (id, product_id) values ($1, $2)`, [`${pre}_pp4b`, p4.id]],
    // profil smazaného/neexistujícího výrobku
    [`insert into product_production_profile (id, product_id) values ($1, 'prod_gaps_neni')`, [`${pre}_pp5`]],
    [`insert into variant_production_profile (id, variant_id, deposit_percentage_override) values ($1, 'variant_gaps_neni', 5)`, [`${pre}_vp5`]],
  ]
  try {
    for (const [sql, p] of fixtures) await q(sql, p)
    for (const id of [p1.id, p2.id, p3.id, p4.id, "prod_gaps_neni", "prod_neexistuje"]) {
      const p = `/store/products/${id}/production-profile`
      sameResponse(G, p, await call(A, "GET", p), await call(B, "GET", p))
    }
    const p = `/store/products/${p1.id}/production-profile`
    sameResponse(G, `${p} bez klíče`, await call(A, "GET", p, { pk: false }), await call(B, "GET", p, { pk: false }), { engine: false })
  } finally {
    await q(`delete from variant_production_profile where id like $1`, [`${pre}%`])
    await q(`delete from product_production_profile where id like $1`, [`${pre}%`])
  }
}

// ── 2. souhlas s cookies ─────────────────────────────────────────────────────────────
{
  const G = "consent-log"
  const octet = () => 1 + Math.floor(Math.random() * 250)
  const ip = `10.${octet()}.${octet()}.${octet()}`
  const since = (await q("select now() t"))[0].t
  const iso = (ms) => new Date(Date.now() + ms).toISOString()
  const cid = (i, side) => `gaps-${run}-${i}-${side}`
  const base = (i, side) => ({ consent_id: cid(i, side), version: 2, preferences: true, analytics: false, marketing: true })
  // [název, tělo podle strany | {raw,type}, další]
  const cases = [
    ["platný", (s) => base(0, s)],
    ["verze jako řetězec", (s) => ({ ...base(1, s), version: " 7 " })],
    ["verze true", (s) => ({ ...base(2, s), version: true })],
    ["verze [3]", (s) => ({ ...base(3, s), version: [3] })],
    ["verze 0x10", (s) => ({ ...base(4, s), version: "0x10" })],
    ["verze 1.5", (s) => ({ ...base(5, s), version: 1.5 })],
    ["verze 0", (s) => ({ ...base(6, s), version: 0 })],
    ["verze 1001", (s) => ({ ...base(7, s), version: 1001 })],
    ["verze chybí", (s) => ({ ...base(8, s), version: undefined })],
    ["verze null", (s) => ({ ...base(9, s), version: null })],
    ["id s mezerami", (s) => ({ ...base(10, s), consent_id: `  ${cid(10, s)}  ` })],
    ["id krátké", (s) => ({ ...base(11, s), consent_id: "abc" })],
    ["id s _", (s) => ({ ...base(12, s), consent_id: `${cid(12, s)}_x` })],
    ["id číslo", (s) => ({ ...base(13, s), consent_id: 123456789 })],
    ["analytics jako řetězec", (s) => ({ ...base(14, s), analytics: "false" })],
    ["marketing chybí", (s) => ({ ...base(15, s), marketing: undefined })],
    ["čas věrohodný", (s) => ({ ...base(16, s), decided_at: iso(-120_000) })],
    ["čas s mikrosekundami", (s) => ({ ...base(17, s), decided_at: iso(-60_000).replace("Z", "123Z") })],
    ["čas starý", (s) => ({ ...base(18, s), decided_at: iso(-3_600_000) })],
    ["čas nesmysl", (s) => ({ ...base(19, s), decided_at: "včera" })],
    ["čas číslem", (s) => ({ ...base(20, s), decided_at: Date.now() })],
    ["navíc klíče", (s) => ({ ...base(21, s), email: "x@y.cz", ip: "1.2.3.4" })],
    ["pole", (s) => [base(22, s)]],
    ["řetězec JSON", () => ({ raw: '"abc"', type: "application/json" })],
    ["číslo JSON", () => ({ raw: "5", type: "application/json" })],
    ["true JSON", () => ({ raw: "true", type: "application/json" })],
    ["jen mezery", () => ({ raw: "  \n ", type: "application/json" })],
    ["dlouhý řetězec JSON", () => ({ raw: '"' + "x".repeat(40) + '"', type: "application/json" })],
    ["mezery + dlouhý řetězec", () => ({ raw: " ".repeat(15) + '"' + "y".repeat(30) + '"', type: "application/json" })],
    ["mezery + krátký konec", () => ({ raw: " ".repeat(25) + "12345", type: "application/json" })],
    ["mezery + číslo uprostřed", () => ({ raw: " ".repeat(12) + "1".repeat(30), type: "application/json" })],
    // Hlášku poškozeného JSON skládá V8 (`JSON.parse`) — Rust má jednotnou hlášku serde
    // (`body::parse`, sdílené všemi routami); srovnává se stav a typ chyby.
    ["neplatný JSON", () => ({ raw: "{nejson", type: "application/json" }), { onlyStatus: true }],
    ["text/plain", (s) => ({ raw: JSON.stringify(base(26, s)), type: "text/plain" })],
    ["application/json; charset", (s) => ({ raw: JSON.stringify(base(27, s)), type: "application/json; charset=utf-8" })],
    ["bez těla", () => ({ raw: undefined })],
  ]
  const send = (base_, body, opts = {}) => {
    const headers = { "x-forwarded-for": ip, ...(opts.headers ?? {}) }
    if (body && typeof body === "object" && !Array.isArray(body) && "raw" in body) return call(base_, "POST", "/store/consent-log", { raw: body.raw ?? "", type: body.type, headers, pk: opts.pk })
    return call(base_, "POST", "/store/consent-log", { body, headers, pk: opts.pk })
  }
  const norm = (r, side) => JSON.parse(JSON.stringify(r).replace(new RegExp(`(gaps-${run}-[0-9]+)-${side}`, "g"), "$1-X"))
  // Deník zapisuje po odeslání odpovědi — po každém požadavku chvíli počkat a vzít nové řádky.
  const seen = new Set((await q("select id from activity_event where created_at >= $1", [since])).map((r) => r.id))
  const newEvents = async () => {
    await sleep(250)
    const rows = await q(`select id, kind, action, status, actor, summary, detail from activity_event
                           where created_at >= $1 and detail->>'cesta' = '/store/consent-log' order by created_at, id`, [since])
    const fresh = rows.filter((r) => !seen.has(r.id))
    for (const r of fresh) seen.add(r.id)
    return fresh.map(({ id, ...e }) => e)
  }
  const events = { a: [], b: [] }
  for (const [name, body, opts = {}] of cases) {
    const a = await send(A, body("a"))
    events.a.push(...(await newEvents()).map((e) => ({ pozadavek: name, ...norm(e, "a") })))
    const b = await send(B, body("b"))
    events.b.push(...(await newEvents()).map((e) => ({ pozadavek: name, ...norm(e, "b") })))
    if (opts.onlyStatus) same(G, `${name} (stav a typ chyby)`, [a.status, a.body?.type], [b.status, b.body?.type])
    else sameResponse(G, name, a, b)
  }
  {
    const [a, b] = [await send(A, base(40, "a"), { pk: false }), await send(B, base(40, "b"), { pk: false })]
    sameResponse(G, "bez publishable klíče", a, b, { engine: false })
  }
  // Řádky: stejné záznamy (id = holý ULID, čas rozhodnutí ±10 min přesně, jinak „teď“).
  const rows = await q(`select id, consent_id, version, preferences, analytics, marketing, decided_at, created_at, updated_at, deleted_at
                          from consent_record where consent_id like $1 order by consent_id`, [`gaps-${run}-%`])
  const pick = (side) => rows.filter((r) => r.consent_id.endsWith(`-${side}`) || r.consent_id.includes(`-${side}_`)).map((r) => {
    const near = Math.abs(new Date(r.decided_at) - new Date(r.created_at)) < 5_000
    return {
      ...norm({ consent_id: r.consent_id, version: r.version, preferences: r.preferences, analytics: r.analytics, marketing: r.marketing }, side),
      id_ulid: /^[0-9A-HJKMNP-TV-Z]{26}$/.test(r.id),
      decided_at: near ? "teď" : r.decided_at.toISOString(),
      decided_ms: r.decided_at.getUTCMilliseconds() === new Date(r.decided_at).getMilliseconds(),
      created_eq_updated: +r.created_at === +r.updated_at,
      deleted_at: r.deleted_at,
    }
  })
  const [ra, rb] = [pick("a"), pick("b")]
  check(G, "nějaké řádky consent_record", ra.length > 5, `${ra.length}`)
  // Čas věrohodný se liší o to, co trvalo poslat stejné tělo oběma (iso() se počítá zvlášť).
  const strip = (r) => r.map(({ decided_at, ...x }) => ({ ...x, decided: decided_at === "teď" ? "teď" : "prohlížeč" }))
  same(G, `řádky consent_record (${ra.length})`, strip(ra), strip(rb))
  // Strop: 30 záznamů za hodinu z adresy (Medusa i Rust počítají každý ve své paměti).
  const ip2 = `10.${octet()}.${octet()}.${octet()}`
  for (const [side, base_] of [["a", A], ["b", B]]) {
    const statuses = []
    for (let i = 0; i < 31; i++) {
      const r = await call(base_, "POST", "/store/consent-log", { body: base(100 + i, side), headers: { "x-forwarded-for": ip2 } })
      statuses.push(r.status)
    }
    results[`strop ${side}`] = statuses
  }
  same(G, "strop 30/h (stavy 31 požadavků)", results["strop a"], results["strop b"])
  delete results["strop a"]
  delete results["strop b"]
  const viaChain = [
    await call(A, "POST", "/store/consent-log", { body: base(140, "a"), headers: { "x-forwarded-for": `9.9.9.9, ${ip2}` } }),
    await call(B, "POST", "/store/consent-log", { body: base(140, "b"), headers: { "x-forwarded-for": `9.9.9.9, ${ip2}` } }),
  ]
  sameResponse(G, "strop: X-Forwarded-For s řetězem → poslední adresa", ...viaChain)
  const neplatny = [
    await call(A, "POST", "/store/consent-log", { body: { consent_id: "x" }, headers: { "x-forwarded-for": ip2 } }),
    await call(B, "POST", "/store/consent-log", { body: { consent_id: "x" }, headers: { "x-forwarded-for": ip2 } }),
  ]
  sameResponse(G, "strop: neplatný záznam je 400 i po stropu", ...neplatny)
  // Provozní deník: zápis /store/* (kdo, cesta, přečištěné tělo, stav). Čas v těle se liší.
  const evNorm = (list) => list.map((e) => e.detail?.telo?.decided_at ? { ...e, detail: { ...e.detail, telo: { ...e.detail.telo, decided_at: "<čas>" } } } : e)
  check(G, "deník: záznamy consent-log", events.a.length >= 20, `${events.a.length}`)
  same(G, `deník: activity_event (${events.a.length})`, evNorm(events.a), evNorm(events.b))
  await q(`delete from consent_record where consent_id like $1`, [`gaps-${run}-%`])
}

// ── 3. platební metody ComGate ───────────────────────────────────────────────────────
{
  const G = "comgate-methods"
  const ROUTE = "GET /ext/payments.comgate.cz/v2.0/method.json"
  const reply = (status, body) => fetch(`${MOCK}/__mock/replies`, { method: "POST", body: JSON.stringify([{ route: ROUTE, status, body }]) })
  const mockCalls = async () => (await (await fetch(`${MOCK}/__mock/calls`)).json()).filter((c) => c.path.endsWith("/method.json")).map((c) => ({ q: c.query, auth: c.auth }))
  const ua = `gaps-check/${run} (Windows NT 10.0; Win64) Café`
  const good = {
    code: 0, message: "OK",
    methods: [
      { id: "card_cz_csob_2", group: "CARD", groupLabel: "Platební karta", name: "  Platba kartou  ", name_short: "Karta", description: "Visa, Mastercard",
        logo: "https://payments.comgate.cz/assets/images/logos/CARD_CZ_CSOB_2.png", logo_120c: "http://nezabezpecene.cz/x.png", logo_240: "https://Example.COM/a b.png",
        logo_240c: "nesmysl", logo_150s: 5, logo_100s: "https://payments.comgate.cz/x.png?q=1#f" },
      { id: "_spatne", name: "pryč" },
      "ne-objekt",
      null,
      { id: "BANK_CZ_RB", group: 7, name: "x".repeat(200), description: "😀".repeat(200) },
      { id: "apple pay" },
      { id: "GPAY" },
    ],
  }
  const scenario = async (name, setup, p, { headers = { "x-shopper-user-agent": ua }, pk = true } = {}) => {
    if (setup) await setup()
    await fetch(`${MOCK}/__mock/reset`, { method: "POST" })
    const a = await call(A, "GET", p, { headers, pk })
    const ca = await mockCalls()
    await fetch(`${MOCK}/__mock/reset`, { method: "POST" })
    const b = await call(B, "GET", p, { headers, pk })
    const cb = await mockCalls()
    sameResponse(G, name, a, b, { engine: pk })
    same(G, `${name} — Cache-Control`, a.cache, b.cache)
    same(G, `${name} — volání ComGate`, ca, cb)
    return { a, b, ca, cb }
  }
  const price = 1000 + Math.floor(Math.random() * 1e6)
  const P = (extra = "") => `/store/comgate/methods?curr=eur&country=sk&lang=sk&price=${price}${extra}`
  await scenario("seznam metod (přečištěný)", () => reply(200, good), P())
  await scenario("tentýž dotaz z paměti (ComGate už 500)", () => reply(500, { message: "chyba" }), P())
  await scenario("jiný dotaz, ComGate 500 → 502", null, P("&x=1").replace(`price=${price}`, `price=${price + 1}`))
  await scenario("ComGate 204 → prázdný seznam", () => reply(204, ""), P().replace(`price=${price}`, `price=${price + 2}`))
  await scenario("ComGate prázdný seznam (nepamatuje se)", () => reply(200, { methods: [] }), P().replace(`price=${price}`, `price=${price + 3}`))
  await scenario("… a znovu se ptá", () => reply(200, good), P().replace(`price=${price}`, `price=${price + 3}`))
  await scenario("ComGate null → 502", () => reply(200, "null"), P().replace(`price=${price}`, `price=${price + 4}`))
  await scenario("ComGate neplatný JSON → 502", () => reply(200, "{nejson"), P().replace(`price=${price}`, `price=${price + 5}`))
  await scenario("methods není pole → []", () => reply(200, { methods: "x" }), P().replace(`price=${price}`, `price=${price + 6}`))
  await scenario("ComGate 401 → 502", () => reply(401, { code: 1400 }), P().replace(`price=${price}`, `price=${price + 7}`))
  // Parametry dotazu (každý s vlastní cenou, ať nic nepřijde z paměti minulého běhu).
  await reply(200, good)
  let n = 10
  for (const qs of ["", "curr=xxx&country=zz&lang=qq", "curr=pln&country=pl&lang=PL", "curr[]=huf&curr[]=czk", "curr[a]=eur", "curr=eur&curr=usd",
    "price=0x10", "price=12.0", "price=-5", "price=abc", "price=", "price=1e3", "price=9007199254740993", "country=el&lang=uk", "nesmysl=1"]) {
    n++
    await scenario(`dotaz ?${qs}`, null, `/store/comgate/methods?${qs}`, { headers: { "x-shopper-user-agent": `${ua} #${n}` } })
  }
  await scenario("bez prohlížeče, ComGate 500", () => reply(500, {}), "/store/comgate/methods?lang=de", { headers: {} })
  await scenario("prázdný prohlížeč, ComGate 500", null, "/store/comgate/methods?lang=fr", { headers: { "x-shopper-user-agent": "" } })
  await scenario("dlouhý prohlížeč (512 znaků)", () => reply(200, good), "/store/comgate/methods", { headers: { "x-shopper-user-agent": `${run}` + "a".repeat(700) } })
  await scenario("bez publishable klíče", null, "/store/comgate/methods", { pk: false })
  await fetch(`${MOCK}/__mock/replies`, { method: "POST", body: "[]" })
}

// ── 4. MFA a Cloud (admin) ───────────────────────────────────────────────────────────
{
  const G = "auth"
  const H = { authorization: `Bearer ${adminToken}` }
  const get = (base, p, headers = {}) => call(base, "GET", p, { headers, pk: false })
  sameResponse(G, "GET /auth/mfa/factors bez faktoru", await get(A, "/auth/mfa/factors", H), await get(B, "/auth/mfa/factors", H))
  sameResponse(G, "GET /auth/mfa/factors bez přihlášení", await get(A, "/auth/mfa/factors"), await get(B, "/auth/mfa/factors"), { engine: false })
  sameResponse(G, "GET /cloud/auth", await get(A, "/cloud/auth"), await get(B, "/cloud/auth"))
  sameResponse(G, "GET /cloud/auth s přihlášením", await get(A, "/cloud/auth", H), await get(B, "/cloud/auth", H))
  // Faktory přímo v kopii (založení přes API by chtělo `encryption_key` modulu auth, ten
  // projekt nemá; seznam jen čte a serializuje): rozpracovaný, vypnutý s metadaty, cizí identity.
  const identity = JSON.parse(Buffer.from(adminToken.split(".")[1], "base64url")).auth_identity_id
  const other = (await q("select id from auth_identity where id <> $1 order by id limit 1", [identity]))[0]?.id
  const ids = [`authmfa_gaps${run}a`, `authmfa_gaps${run}b`, `authmfa_gaps${run}c`]
  try {
    await q(`insert into auth_mfa_factor (id, auth_identity_id, provider, status, provider_metadata, metadata) values
             ($1, $4, 'totp', 'pending', '{"secret":"tajne"}', null),
             ($2, $4, 'totp', 'disabled', '{"secret":"x"}', '{"label":"gaps","n":1}'),
             ($3, $5, 'totp', 'pending', null, null)`, [...ids, identity, other])
    const [a, b] = [await get(A, "/auth/mfa/factors", H), await get(B, "/auth/mfa/factors", H)]
    sameResponse(G, "GET /auth/mfa/factors se dvěma faktory", a, b)
    if (VERBOSE) console.log(JSON.stringify(a.body))
    check(G, "faktory bez provider_metadata", a.body?.mfa_factors?.length === 2 && !("provider_metadata" in a.body.mfa_factors[0]), short(a.body))
    await q("update auth_mfa_factor set deleted_at = now() where id = $1", [ids[0]])
    sameResponse(G, "GET /auth/mfa/factors se smazaným faktorem", await get(A, "/auth/mfa/factors", H), await get(B, "/auth/mfa/factors", H))
  } finally {
    await q("delete from auth_mfa_factor where id = any($1)", [ids])
  }
}

await db.end()
console.log("oblast".padEnd(22), "shoda")
let ok = 0, total = 0
for (const [g, r] of Object.entries(results)) {
  console.log(g.padEnd(22), `${r.ok}/${r.total}`)
  ok += r.ok
  total += r.total
}
if (fails.length) {
  console.log(`\nRozdíly (${fails.length}):`)
  for (const f of fails.slice(0, VERBOSE ? 1000 : 40)) console.log(`- ${f}`)
}
console.log(`\nCELKEM ${ok}/${total} ${ok === total ? "VŠE SEDÍ" : "NESEDÍ"}`)
process.exit(ok === total ? 0 : 1)
