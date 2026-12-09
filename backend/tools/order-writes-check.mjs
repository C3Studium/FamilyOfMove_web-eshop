// Zápisy objednávek zákazníka: Medusa ↔ Rust (díl „zápisy objednávek“).
//
//   node backend-rs/tools/checkout-db.mjs --to=eshop_orderwrites_test
//   node backend-rs/tools/checkout-stack.mjs --mock-port=9342 --medusa-port=9341 \
//        --db=postgres://eshop:eshop-local@127.0.0.1:55432/eshop_orderwrites_test
//   # Rust :9304 nad eshop_orderwrites_test (ENGINE_WRITE=1, MEDUSA_URL=:9341, mock :9342)
//   node backend-rs/tools/order-writes-check.mjs [--only=notes] [--dump] [--strict=http://localhost:9314]
//
// Každý scénář si založí DVĚ stejné objednávky přes Store API Medusy (dvojčata, prefix
// `rs-ow+<čas>-`): na první pošle požadavky Meduse (:9341), na druhou Rustu (:9304).
// Po každém kroku porovná:
//   - odpověď (stav + tělo),
//   - stav DB objednávky (deník zakázky, žádosti, rezervace, změny objednávky, …),
//   - nové řádky `notification` (zvonek, e-maily) a `activity_event` (deník HTTP),
//   - e-maily, které došly na mock (`/api/internal/email/send`: šablona, adresát, data).
// Id, časy, čísla objednávek, tokeny a e-maily dvojčat se před srovnáním nahradí značkami.
// Nikdy nic skutečného: platby jen systémové / mock ComGate, e-maily jen do mocku.
// `--strict=<url>` = druhý Rust s ORDER_ACCESS_STRICT=1: ověří přísný režim přístupu.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d
const A = arg("a", "http://localhost:9341")
const B = arg("b", "http://localhost:9304")
const MOCK = arg("mock", "http://127.0.0.1:9342")
const DB = arg("db", "postgres://eshop:eshop-local@127.0.0.1:55432/eshop_orderwrites_test")
const ONLY = arg("only", "")
const STRICT = arg("strict", "")
const DUMP = process.argv.includes("--dump")
process.env.MEDUSA_URL = A
const fx = await import("./orders-fixtures.mjs")

const modules = process.env.BACKEND_NODE_MODULES || path.resolve(here, "../../backend/node_modules")
const pgDir = fs.readdirSync(path.join(modules, ".pnpm")).filter((d) => /^pg@\d/.test(d)).sort().pop()
const { Client } = createRequire(path.join(modules, ".pnpm", pgDir, "node_modules/pg/package.json"))("pg")
if (!/_(checkout|test)$/.test(new URL(DB).pathname)) throw new Error("Srovnání zapisuje — jen do DB končící _test/_checkout.")
const db = new Client({ connectionString: DB })
await db.connect()
const q = async (sql, params = []) => (await db.query(sql, params)).rows

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log(...a)

// ── HTTP ───────────────────────────────────────────────────────────────────────
const admin = await fx.adminToken()
const PK = await fx.publishableKey(admin)
const store = fx.client(PK)

async function call(base, { method = "GET", path: p, body, token, raw }) {
  const h = { "x-publishable-api-key": PK }
  if (body !== undefined) h["content-type"] = "application/json"
  if (token) h.authorization = `Bearer ${token}`
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) })
  const text = await r.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: r.status, body: json, engine: r.headers.get("x-engine") }
}

const mockReset = () => fetch(`${MOCK}/__mock/reset`, { method: "POST" })
const mockCalls = async () => (await (await fetch(`${MOCK}/__mock/calls`)).json()).filter((c) => !c.path.startsWith("/api/revalidate"))

// ── zákazníci a objednávky ─────────────────────────────────────────────────────
const STAMP = Date.now()
const mail = (who) => `rs-ow+${STAMP}-${who}@localhost.test`
const { regions } = await store.get("/store/regions?fields=id,currency_code")
const CZ = regions.find((r) => r.currency_code === "czk").id
const V = {
  regular1: "variant_01M915NG5R9RHN9EBJ0JG2TGKE",
  regular2: "variant_01M915GZTP0Y01GFDBSARQKDGG",
  regular3: "variant_01M915NH47P5QMKCHA7PZTBYWW",
  mto: "variant_01M915H0KJCKSVSKWX589638SJ",
}
const SO = { pickup: "so_01M915GZ3KPC0N2T89EE11HAMC", address: "so_01M915GZ8672EBHA5Y5CPZ6EE8", balikovna: "so_01M915GZAJ8WQK58XVRW0CFFCK" }

async function register(email, last = "Ow") {
  const reg = await (await fetch(`${A}/auth/customer/emailpass/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "secret123" }) })).json()
  await store.post("/store/customers", { email, first_name: "Rs", last_name: last }, reg.token)
  const login = await (await fetch(`${A}/auth/customer/emailpass`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "secret123" }) })).json()
  return login.token
}

async function giftVoucherCode(value) {
  const r = await fetch(`${A}/admin/gift-vouchers`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${admin}` },
    body: JSON.stringify({ kind: "physical", value, buyer_name: "rs-ow", payment: "cash", paid: true, send: false }),
  })
  return (await r.json()).gift_voucher?.code
}

const customers = {}
async function customer(who) {
  if (!customers[who]) customers[who] = { email: mail(who), token: await register(mail(who), who.toUpperCase()) }
  return customers[who]
}

/** Platba kartou přes mock ComGate: relace s údaji brány, „zaplaceno“ před dokončením. */
const comgate = (delivery) => ({
  provider: "pp_comgate_comgate",
  sessionData: { method: "CARD_CZ_CSOB_2", first_name: "Rs", last_name: "Ow", country_code: "cz", billing_city: "Praha", billing_street: "Na Příkopě 1", billing_postal_code: "11000", shipping_city: "Praha", shipping_street: "Na Příkopě 1", shipping_postal_code: "11000", delivery, lang: "cs" },
  afterSession: async (session) => {
    const trans = session?.data?.transId
    if (!trans) throw new Error("ComGate relace bez transId")
    await fetch(`${MOCK}/__mock/comgate/${trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAID" }) })
  },
})

/** Objednávka podle druhu; `who` = registrovaný zákazník (jinak host). */
async function order(kind, who) {
  const c = who ? await customer(who) : { email: mail(`guest-${kind}`), token: undefined }
  const base = { token: c.token, email: c.email, region: CZ }
  let id
  if (kind === "mto" || kind === "mto-mixed") {
    id = await fx.placeOrder(store, {
      ...base,
      lines: [{ variant_id: V.mto, quantity: 1, metadata: { made_to_order: { specification: "" } } }, ...(kind === "mto-mixed" ? [{ variant_id: V.regular1, quantity: 1 }] : [])],
      shipping: SO.pickup,
      provider: "pp_system_default",
      madeToOrder: true,
      promo: await giftVoucherCode(5000),
    })
    // Zakázku zakládá subscriber `initialize-merchant-order` — počkat na ni.
    for (let i = 0; i < 40; i++) {
      if ((await q("select 1 from production_order where order_id = $1 and deleted_at is null", [id])).length) break
      await sleep(250)
    }
  } else if (kind === "pickup") {
    id = await fx.placeOrder(store, { ...base, lines: [{ variant_id: V.regular3, quantity: 1 }, { variant_id: V.regular1, quantity: 2 }], shipping: SO.pickup, provider: "pp_osobni-odber_pickup" })
  } else if (kind === "card") {
    // Kartou přes mock ComGate (zaplaceno před dokončením košíku).
    id = await fx.placeOrder(store, { ...base, lines: [{ variant_id: V.regular1, quantity: 2 }, { variant_id: V.regular2, quantity: 1 }], shipping: SO.address, ...comgate("HOME_DELIVERY") })
  } else if (kind === "balikovna") {
    id = await fx.placeOrder(store, {
      ...base,
      lines: [{ variant_id: V.regular1, quantity: 1 }],
      shipping: SO.balikovna,
      ...comgate("PICKUP"),
      metadata: { balikovna_point_id: "12345", balikovna_point_zip: "11000", balikovna_point_name: "Praha 1 (rs-ow)", balikovna_point_address: "Jindřišská 14", balikovna_point_subtype: "POSTA" },
    })
  } else if (kind === "dobirka") {
    id = await fx.placeOrder(store, { ...base, lines: [{ variant_id: V.regular1, quantity: 2 }, { variant_id: V.regular2, quantity: 1 }], shipping: SO.address, provider: "pp_dobirka_ceska-posta" })
  } else throw new Error(kind)
  await sleep(1500) // subscribery objednávky (e-maily, fáze) ať doběhnou před krokem
  const [{ display_id }] = await q('select display_id from "order" where id = $1', [id])
  const token = (await store.get(`/store/orders/${id}/self-service`)).token
  return { id, display_id: String(display_id), token, email: c.email, customer: c.token }
}

/** Dvojčata: [pro Medusu, pro Rust]. */
const twins = async (kind, who) => {
  const pair = [await order(kind, who), await order(kind, who)]
  await sameMetadataKeys(pair)
  return pair
}

// ── snímek DB a normalizace ────────────────────────────────────────────────────
const ORDER_TABLES = [
  ["production_note", "select id, order_id, production_order_id, text, images, image_url, visible_to_customer, created_by, batch_id, deleted_at from production_note where order_id = $1 order by created_at, id"],
  ["return_request", "select * from return_request where order_id = $1 order by created_at, id"],
  ["production_order", "select * from production_order where order_id = $1 order by created_at, id"],
  ["order", 'select id, status, version, metadata, canceled_at, email from "order" where id = $1'],
  // Změny objednávky (i zahozené náhledy úprav) a jejich akce.
  [
    "order_change",
    `select change_type, description, internal_note, status, version, created_by, deleted_at is not null as deleted,
            (select json_agg(json_build_object('action', a.action, 'details', a.details, 'applied', a.applied, 'deleted', a.deleted_at is not null)
                    order by a.action, (a.details->>'quantity')::numeric nulls first, (a.details->>'quantity_diff')::numeric nulls first)
               from order_change_action a where a.order_change_id = oc.id) as actions
       from order_change oc where order_id = $1 order by created_at`,
  ],
]

async function snapshot(o, since) {
  const out = {}
  for (const [name, sql] of ORDER_TABLES) out[name] = await q(sql, [o.id])
  out.notification = await q(
    `select "to", channel, template, data, trigger_type, resource_id, resource_type, idempotency_key, provider_id, status, receiver_id, original_notification_id
       from notification where created_at >= $1 and (resource_id = $2 or idempotency_key like '%' || $2 || '%' or "to" = $3 or data::text like '%#' || $4 || '%')
      order by idempotency_key nulls last, channel`,
    [since, o.id, o.email, o.display_id],
  )
  out.activity_event = await q(
    `select kind, action, status, actor, ref_type, ref_id, summary, detail from activity_event
      where created_at >= $1 and (detail->>'cesta' like '%' || $2 || '%' or ref_id = $2) order by action, created_at`,
    [since, o.id],
  )
  return out
}

const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?\b/g
const ULID = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g
const PREFIXED = /\b[a-z]{2,8}_[0-9A-HJKMNP-TV-Z]{26}\b/g

function normalizer(o) {
  const pairs = [
    [o.id, "<order>"],
    [o.token, "<token>"],
    [o.email, "<email>"],
  ].filter(([v]) => v)
  return (v) => {
    let s = JSON.stringify(v)
    for (const [from, to] of pairs) s = s.split(from).join(to)
    s = s.replace(new RegExp(`#${o.display_id}\\b`, "g"), "#<display>")
    s = s.replace(new RegExp(`"${o.display_id}"`, "g"), '"<display>"')
    s = s.replace(new RegExp(`(-\\d{4}-)${o.display_id}\\b`, "gi"), "$1<display>")
    // Název souboru dokladu s číslem objednávky (`Potvrzeni-objednavky-266.pdf`, `…-266-doplatek.pdf`).
    s = s.replace(new RegExp(`([A-Za-z]-)${o.display_id}((-[a-z0-9]+)*\\.pdf)`, "g"), "$1<display>$2")
    s = s.replace(new RegExp(`(display_id|orderNumber)":${o.display_id}\\b`, "g"), '$1":"<display>"')
    s = s.replace(ISO, "<t>").replace(PREFIXED, (m) => `${m.split("_")[0]}_<id>`).replace(ULID, "<id>")
    s = s.replace(/"(trvalo|duration)_?[mM]s":\d+/g, '"$1Ms":0')
    // Časová razítka v klíčích (`withdrawal-received:<e-mail>:<ms>`) a české datum s časem.
    s = s.replace(/\b1\d{12}\b/g, "<ms>").replace(/\b\d{1,2}\. \d{1,2}\. \d{4} v \d{2}:\d{2}\b/g, "<datum v čas>")
    // Podepsaný odkaz na soukromý doklad (čas a podpis se liší).
    s = s.replace(/\?X-Amz-Algorithm=[^"]*/g, "?<podpis>")
    s = s.replace(/pozvanka-[0-9a-f]{8}/g, "pozvanka-<otisk>")
    // Platba v mocku ComGate (pořadové číslo transakce).
    s = s.replace(/MOCK-\d{4}-[0-9A-Z]{4}/g, "MOCK-<trans>")
    // Odkaz na doplatek nese HMAC `balance:<id objednávky>` (u dvojčat jiný).
    s = s.replace(/pay-balance\?token=[0-9a-f]{32}/g, "pay-balance?token=<doplatek>")
    // Číslo objednávky ve volném textu (veřejný formulář odstoupení).
    s = s.replace(new RegExp(`(objednávk[ay]:? |jiny-)${o.display_id}\\b`, "g"), "$1<display>")
    return JSON.parse(s)
  }
}

// confirmation_pdf_sha256: PDF potvrzení nese číslo objednávky → u dvojčat jiný otisk.
const ignoreKeys = new Set(["created_at", "updated_at", "duration_ms", "trvaloMs", "confirmation_pdf_sha256"])
// Pořadí položek objednávky Medusa neurčuje (fyzické pořadí řádků) a dvojčata ho mají
// každé jiné — pole položek a řádky položek v textech se porovnávají seřazené.
const ITEM_LINE = / (ks|pcs) · |^\d+× /
const sortItemLines = (s) => {
  if (!s.includes("\n") || !ITEM_LINE.test(s)) return s
  const lines = s.split("\n")
  const out = []
  for (let i = 0; i < lines.length; ) {
    if (!ITEM_LINE.test(lines[i])) {
      out.push(lines[i++])
      continue
    }
    const run = []
    while (i < lines.length && ITEM_LINE.test(lines[i])) run.push(lines[i++])
    out.push(...run.sort())
  }
  return out.join("\n")
}
function strip(v) {
  if (typeof v === "string") return sortItemLines(v)
  if (Array.isArray(v)) {
    const a = v.map(strip)
    const itemish = a.length > 1 && a.every((x) => x && typeof x === "object" && ("title" in x || "line_item_id" in x))
    return itemish ? a.sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))) : a
  }
  if (v && typeof v === "object") {
    const o = {}
    for (const k of Object.keys(v).sort()) if (!ignoreKeys.has(k)) o[k] = strip(v[k])
    return o
  }
  return v
}

function diff(a, b, p = "") {
  if (JSON.stringify(a) === JSON.stringify(b)) return []
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].flatMap((k) => diff(a[k], b[k], `${p}/${k}`))
  }
  return [`${p}: ${JSON.stringify(a)?.slice(0, 300)} ≠ ${JSON.stringify(b)?.slice(0, 300)}`]
}

// ── běh ───────────────────────────────────────────────────────────────────────
let pass = 0
let fail = 0
const failures = []

/** Jeden krok na obě dvojčata. `make(o)` vrátí požadavek pro danou objednávku. */
async function step(name, pair, make, { settle = 1200, compareDb = true, snap } = {}) {
  const sides = []
  for (const [base, o] of [[A, pair[0]], [B, pair[1]]]) {
    const n = normalizer(o)
    await mockReset()
    const [{ now: since }] = await q("select now() - interval '50 milliseconds' as now")
    const res = await call(base, make(o))
    await sleep(settle)
    const mails = (await mockCalls())
      .filter((c) => c.path === "/api/internal/email/send")
      .map((c) => JSON.parse(c.body))
      .filter((m) => m.to === o.email || m.to === "majitelka@obchod.test" || m.to === "vyvojar@obchod.test")
      .map((m) => ({ template: m.template, to: m.to, data: m.data, texts: m.texts ?? null, legal_facts: m.legal_facts ?? null }))
      .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))
    const snapOf = compareDb ? { ...(await snapshot(o, since)), ...(snap ? await snap(o) : {}) } : {}
    sides.push({ engine: res.engine, res: strip(n({ status: res.status, body: res.body })), db: strip(n(snapOf)), mails: strip(n(mails)) })
  }
  const [m, r] = sides
  const parts = [
    ["odpověď", m.res, r.res],
    ["DB", m.db, r.db],
    ["e-maily", m.mails, r.mails],
  ]
  for (const [what, x, y] of parts) {
    const d = diff(x, y)
    const label = `${name} · ${what}`
    if (d.length) {
      fail++
      failures.push({ label, d })
      log(`  ✗ ${label}\n      ${d.slice(0, 8).join("\n      ")}`)
    } else {
      pass++
      if (DUMP) log(`  ✓ ${label}`)
    }
  }
  if (r.engine !== "rust") log(`  ! ${name}: Rust odpověď nevyřídil sám (x-engine: ${r.engine})`)
  if (DUMP) log(JSON.stringify({ medusa: m, rust: r }, null, 1).slice(0, 4000))
  return sides
}

const scenarios = []
const scenario = (name, fn) => scenarios.push({ name, fn })

// ── zakázka: zprávy a prosba o úpravu ──────────────────────────────────────────
scenario("notes", async () => {
  const pair = await twins("mto", "a")
  const p = (o) => `/store/made-to-order/${o.id}/notes`
  await step("notes prázdná", pair, (o) => ({ method: "POST", path: p(o), body: { text: "  " } }))
  await step("notes text", pair, (o) => ({ method: "POST", path: p(o), body: { text: "Prosím zelenější glazuru, díky! (rs-ow)" } }))
  await step("notes fotky", pair, (o) => ({ method: "POST", path: p(o), body: { image_urls: ["http://127.0.0.1:9900/eshop-media/a.jpg", "http://127.0.0.1:9900/eshop-media/b.jpg"] } }))
  await step("notes špatná url", pair, (o) => ({ method: "POST", path: p(o), body: { image_urls: ["nic"] } }))
  await step("notes cizí zakázka", pair, (o) => ({ method: "POST", path: p(o), body: { text: "x", production_order_id: "01M00000000000000000000000" } }))
  await step("notes bez zakázky", await twins("pickup"), (o) => ({ method: "POST", path: p(o), body: { text: "x" } }))
})

scenario("tweak", async () => {
  const pair = await twins("mto", "a")
  const p = (o) => `/store/orders/${o.id}/request-tweak`
  await step("tweak bez přihlášení", pair, (o) => ({ method: "POST", path: p(o), body: { message: "Prosím menší" } }))
  await step("tweak krátká", pair, (o) => ({ method: "POST", path: p(o), body: { message: "abc" }, token: o.customer }))
  await step("tweak ok", pair, (o) => ({ method: "POST", path: p(o), body: { message: "Prosím o trochu menší ucho (rs-ow)." }, token: o.customer }))
  await step("tweak znovu do 24 h", pair, (o) => ({ method: "POST", path: p(o), body: { message: "A ještě tmavší (rs-ow)." }, token: o.customer }))
  const b = await customer("b")
  await step("tweak cizí zákazník", pair, (o) => ({ method: "POST", path: p(o), body: { message: "Cizí prosba (rs-ow)." }, token: b.token }))
})

scenario("tracking", async () => {
  const pair = await twins("pickup")
  // Reklamace přes Medusu u obou dvojčat, pak „schválit“ v DB.
  const claims = []
  for (const o of pair) {
    const { order: full } = await store.get(`/store/orders/${o.id}?fields=id,*items`)
    const line = full.items.find((i) => i.variant_id === V.regular3)
    const r = await store.post(`/store/orders/${o.id}/claims`, { token: o.token, kind: "reklamace", reason: "Prasklé (rs-ow).", requested_resolution: "replace", items: [{ id: line.id, quantity: 1 }] })
    claims.push(r.id)
    o.claim = r.id
  }
  await sleep(1500)
  const p = (o) => `/store/orders/${o.id}/claims/${o.claim}/tracking`
  await step("tracking čeká na schválení", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, tracking: "DR1234567CZ" } }))
  await q("update return_request set status = 'approved' where id = any($1)", [claims])
  await step("tracking špatný token", pair, (o) => ({ method: "POST", path: p(o), body: { token: "x".repeat(32), tracking: "DR1234567CZ" } }))
  await step("tracking chybí číslo", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, tracking: " " } }))
  await step("tracking ok", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, tracking: "DR1234567CZ" } }))
  await step("tracking znovu stejné", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, tracking: "DR1234567CZ" } }))
  await step("tracking cizí žádost", pair, (o) => ({ method: "POST", path: `/store/orders/${o.id}/claims/01M00000000000000000000000/tracking`, body: { token: o.token, tracking: "DR1" } }))
})

// ── reklamace, vrácení, odstoupení ─────────────────────────────────────────────
const adminApi = async (method, p, body) => {
  const r = await fetch(`${A}${p}`, { method, headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await r.text()
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${text.slice(0, 300)}`)
  return JSON.parse(text)
}
/** Zachytí platby objednávky (admin API Medusy — jen systémoví / místní poskytovatelé). */
async function capture(o) {
  const { order } = await adminApi("GET", `/admin/orders/${o.id}?fields=id,*payment_collections.payments`)
  for (const pc of order.payment_collections) for (const p of pc.payments) if (!p.captured_at) await adminApi("POST", `/admin/payments/${p.id}/capture`, {})
  await sleep(1500)
}
/** Vyexpeduje a označí odeslané všechny výrobky. */
async function ship(o) {
  const { order } = await adminApi("GET", `/admin/orders/${o.id}?fields=id,*items`)
  const items = order.items.filter((i) => i.variant_id).map((i) => ({ id: i.id, quantity: i.quantity }))
  await adminApi("POST", `/admin/orders/${o.id}/fulfillments`, { items })
  const { order: f } = await adminApi("GET", `/admin/orders/${o.id}?fields=id,*fulfillments`)
  const ful = f.fulfillments.find((x) => !x.canceled_at)
  await adminApi("POST", `/admin/orders/${o.id}/fulfillments/${ful.id}/shipments`, { items })
  await sleep(1500)
}
const lines = async (o) => (await store.get(`/store/orders/${o.id}?fields=id,*items`)).order.items.filter((i) => i.variant_id).sort((a, b) => a.variant_id.localeCompare(b.variant_id))
const PHOTO = "data:image/jpeg;base64," + Buffer.from("rs-ow fotka vady ".repeat(20)).toString("base64")

scenario("claims", async () => {
  const pair = await twins("pickup")
  const p = (o) => `/store/orders/${o.id}/claims`
  for (const o of pair) o.lines = await lines(o)
  await step("claims GET", pair, (o) => ({ path: `${p(o)}?token=${o.token}` }))
  await step("claims GET špatný token", pair, (o) => ({ path: `${p(o)}?token=abc` }))
  await step("claims neplatné tělo", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "nic" } }))
  await step("claims reklamace bez popisu", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "reklamace", requested_resolution: "refund", items: [{ id: o.lines[0].id, quantity: 1 }] } }))
  await step("claims reklamace oprava", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "reklamace", reason: "Prasklé", requested_resolution: "repair", items: [{ id: o.lines[0].id, quantity: 1 }] } }))
  await step("claims reklamace moc kusů", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "reklamace", reason: "Prasklé", requested_resolution: "replace", items: [{ id: o.lines[0].id, quantity: 9 }] } }))
  await step("claims reklamace špatný účet", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "reklamace", reason: "Prasklé", requested_resolution: "refund", items: [{ id: o.lines[0].id, quantity: 1 }], refund_account: "123/0800" } }))
  await step("claims poškozený kus bez fotky", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "reklamace", reason: "Ulomené ucho", requested_resolution: "replace", items: [{ id: o.lines[0].id, quantity: 1 }], damage_cause: "damaged" } }))
  await step("claims reklamace přepravou s fotkou", pair, (o) => ({
    method: "POST",
    path: p(o),
    body: { token: o.token, kind: "reklamace", reason: "Krabice rozmačkaná, miska prasklá (rs-ow).", requested_resolution: "refund", items: [{ id: o.lines[0].id, quantity: 1 }, { id: o.lines[1].id, quantity: "2" }], damage_cause: "carrier", refund_account: "19-2000145399/0800", photos: [{ filename: "Fotka vady č.1.jpg", mime_type: "image/jpeg", data: PHOTO }] },
  }), { settle: 2500 })
  await step("claims GET po reklamaci", pair, (o) => ({ path: `${p(o)}?token=${o.token}` }))
  await step("claims druhá reklamace", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "reklamace", reason: "Ještě jedna", requested_resolution: "replace", items: [{ id: o.lines[0].id, quantity: 1 }] } }))
  await step("claims odstoupení vedle reklamace (auto-zrušení → Medusa)", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "odstoupeni", items: [], refund_account: null } }), { settle: 3000 })
})

scenario("withdraw", async () => {
  const pair = await twins("dobirka", "a")
  for (const o of pair) {
    await ship(o)
    o.lines = await lines(o)
  }
  const p = (o) => `/store/orders/${o.id}/claims`
  await step("withdraw GET odesláno", pair, (o) => ({ path: `${p(o)}?token=${o.token}` }))
  await step("withdraw bez účtu", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "odstoupeni", items: [{ id: o.lines[0].id, quantity: 1 }], refund_account: "" } }))
  await step("withdraw část", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "odstoupeni", reason: "Nelíbí se mi barva.", items: [{ id: o.lines[0].id, quantity: 1 }], refund_account: "2000145399/0800", customer_name: "Jana Nováková" } }), { settle: 2500 })
  await step("withdraw druhé odstoupení", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "odstoupeni", items: [], refund_account: "2000145399/0800" } }))
  await step("withdraw GET", pair, (o) => ({ path: `${p(o)}?token=${o.token}` }))
})

scenario("vraceni", async () => {
  const pair = await twins("pickup")
  for (const o of pair) {
    await capture(o)
    o.lines = await lines(o)
  }
  const p = (o) => `/store/orders/${o.id}/claims`
  await step("vraceni bez položek", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "vraceni", items: [] } }))
  await step("vraceni zaplacené", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "vraceni", items: [{ id: o.lines[1].id, quantity: 2 }], refund_account: "CZ6508000000192000145399" } }), { settle: 2500 })
  await step("vraceni GET", pair, (o) => ({ path: `${p(o)}?token=${o.token}` }))
})

scenario("return-requests", async () => {
  const pair = await twins("pickup")
  const body = (o, extra) => ({ order_display_id: `#${o.display_id}`, email: o.email, reason: "Nesedí barva (rs-ow).", ...extra })
  await step("return-requests neplatné", pair, (o) => ({ method: "POST", path: "/store/return-requests", body: { email: "x" } }), { compareDb: false })
  await step("return-requests cizí e-mail", pair, (o) => ({ method: "POST", path: "/store/return-requests", body: body(o, { email: "nikdo@localhost.test" }) }))
  await step("return-requests reklamace", pair, (o) => ({ method: "POST", path: "/store/return-requests", body: body(o, { kind: "reklamace", requested_resolution: "replace", items: "Miska, 1 ks" }) }), { settle: 2500 })
  await step("return-requests další (stejná odpověď)", pair, (o) => ({ method: "POST", path: "/store/return-requests", body: body(o, { kind: "reklamace", requested_resolution: "refund" }) }))
})

scenario("withdrawals", async () => {
  const pair = await twins("pickup")
  for (const o of pair) await capture(o)
  const body = (o, extra) => ({ name: "Jana Nováková", order_number: `${o.display_id}`, email: o.email, note: "Rozmyslela jsem si to.", ...extra })
  await step("withdrawals neplatné", pair, (o) => ({ method: "POST", path: "/store/withdrawals", body: { name: "" } }), { compareDb: false })
  await step("withdrawals past na roboty", pair, (o) => ({ method: "POST", path: "/store/withdrawals", body: body(o, { website: "x" }) }))
  await step("withdrawals ruční (jiný e-mail)", pair, (o) => ({ method: "POST", path: "/store/withdrawals", body: body(o, { email: `jiny-${o.display_id}@localhost.test` }) }))
  await step("withdrawals odstoupení", pair, (o) => ({ method: "POST", path: "/store/withdrawals", body: body(o) }), { settle: 2500 })
})

// ── fotky k zakázce ────────────────────────────────────────────────────────────
scenario("media", async () => {
  const pair = await twins("pickup")
  const file = (name) => ({ filename: name, mime_type: "image/jpeg", data: PHOTO })
  await step("media bez cíle", pair, () => ({ method: "POST", path: "/store/made-to-order/media", body: { files: [file("a.jpg")] } }), { compareDb: false })
  await step("media bez souborů", pair, (o) => ({ method: "POST", path: "/store/made-to-order/media", body: { order_id: o.id, files: [] } }), { compareDb: false })
  await step("media špatný formát", pair, (o) => ({ method: "POST", path: "/store/made-to-order/media", body: { order_id: o.id, files: [{ ...file("a.gif"), mime_type: "image/gif" }] } }), { compareDb: false })
  await step("media cizí košík", pair, () => ({ method: "POST", path: "/store/made-to-order/media", body: { cart_id: "cart_01M00000000000000000000000", files: [file("a.jpg")] } }), { compareDb: false })
  await step("media dvě fotky", pair, (o) => ({ method: "POST", path: "/store/made-to-order/media", body: { order_id: o.id, files: [file("Zahrada č.1.JPG"), file("🌹.png")] } }), { compareDb: false })
})

// ── kurzy ──────────────────────────────────────────────────────────────────────
const JWT = (fs.readFileSync(path.resolve(here, "../../backend/.env"), "utf8").match(/^JWT_SECRET=(.*)$/m)?.[1] ?? "").trim()
const crypto = await import("node:crypto")
const reservationToken = (id) => crypto.createHmac("sha256", JWT).update(`course-reservation:${id}`).digest("hex").slice(0, 32)
const ulid = () => {
  const A = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
  let t = Date.now()
  let s = ""
  for (let i = 0; i < 10; i++) (s = A[t % 32] + s), (t = Math.floor(t / 32))
  for (let i = 0; i < 16; i++) s += A[Math.floor(Math.random() * 32)]
  return s
}
async function courseTerm(hoursAhead, capacity = 10) {
  const id = ulid()
  const at = new Date(Date.now() + hoursAhead * 3600_000).toISOString()
  await q(
    `insert into course_term (id, title, location, starts_at, duration_minutes, capacity, price_single, raw_price_single, status)
     values ($1, $2, 'Ateliér (rs-ow)', $3, 120, $4, 900, '{"value":"900","precision":20}', 'published')`,
    [id, `Kurz rs-ow ${STAMP} ${hoursAhead} h`, at, capacity],
  )
  return id
}
async function reservation(term, email, { customer = null, party = 2 } = {}) {
  const id = ulid()
  await q(
    `insert into course_reservation (id, term_id, customer_id, name, email, phone, party_size, pricing_tier, total_price, raw_total_price,
       payment_method, payment_status, amount_due, raw_amount_due, status, source)
     values ($1, $2, $3, 'Rs Kurzistka', $4, '+420777000444', $5, 'single', $6, $7, 'on_site', 'on_site', $6, $7, 'active', 'web')`,
    [id, term, customer, email, party, party * 900, JSON.stringify({ value: String(party * 900), precision: 20 })],
  )
  return { id, email, display_id: "x-none", token: reservationToken(id) }
}
const COURSE_TABLES = async (o) => ({
  course_reservation: await q("select status, cancel_request_status, cancel_request_note, cancelled_at is not null as cancelled, payment_status, party_size from course_reservation where id = $1", [o.id]),
  course_waitlist: await q("select term_id, name, email, phone, note, party_size, status from course_waitlist where email = $1", [o.email]),
})

scenario("courses", async () => {
  const [{ id: fullTerm }] = await q(`select id from course_term where deleted_at is null and status = 'published' and starts_at > now() + interval '1 day' and title like 'Ukázka%' limit 1`)
  const wl = [{ id: "x-waitlist", email: mail("wl-m"), display_id: "x-none" }, { id: "x-waitlist", email: mail("wl-r"), display_id: "x-none" }]
  const body = (o, extra) => ({ term_id: fullTerm, name: "Rs Čekatelka", email: o.email, phone: "+420777000555", party_size: 2, note: "Klidně i jiný termín.", ...extra })
  const opts = { snap: COURSE_TABLES }
  await step("waitlist neplatné jméno", wl, (o) => ({ method: "POST", path: "/store/courses/waitlist", body: body(o, { name: "R" }) }), opts)
  await step("waitlist neplatný e-mail", wl, (o) => ({ method: "POST", path: "/store/courses/waitlist", body: body(o, { email: "nic" }) }), opts)
  await step("waitlist neznámý termín", wl, (o) => ({ method: "POST", path: "/store/courses/waitlist", body: body(o, { term_id: "nic" }) }), opts)
  await step("waitlist zapsat", wl, (o) => ({ method: "POST", path: "/store/courses/waitlist", body: body(o) }), opts)
  await step("waitlist znovu", wl, (o) => ({ method: "POST", path: "/store/courses/waitlist", body: body(o) }), opts)
  const freeTerm = await courseTerm(24 * 10)
  await step("waitlist termín má volno", wl, (o) => ({ method: "POST", path: "/store/courses/waitlist", body: body(o, { term_id: freeTerm }) }), opts)

  const lateTerm = await courseTerm(12)
  const late = [await reservation(lateTerm, mail("late-m")), await reservation(lateTerm, mail("late-r"))]
  const cancel = (o, q2 = `?token=${o.token}`) => `/store/courses/reservations/${o.id}/cancel${q2}`
  await step("kurz zrušení bez tokenu", late, (o) => ({ method: "POST", path: cancel(o, ""), body: {} }), opts)
  await step("kurz pozdní zrušení = žádost", late, (o) => ({ method: "POST", path: cancel(o), body: { reason: "Onemocněla jsem (rs-ow)." } }), opts)
  await step("kurz pozdní zrušení znovu", late, (o) => ({ method: "POST", path: cancel(o), body: {} }), opts)
  const early = [await reservation(freeTerm, mail("early-m")), await reservation(freeTerm, mail("early-r"))]
  const edit = (o, q2 = `?token=${o.token}`) => `/store/courses/reservations/${o.id}/edit${q2}`
  await step("kurz úprava neplatná", early, (o) => ({ method: "POST", path: edit(o), body: { party_size: 0 } }), opts)
  await step("kurz úprava bez tokenu", early, (o) => ({ method: "POST", path: edit(o, ""), body: { party_size: 3 } }), opts)
  await step("kurz úprava (→ Medusa)", early, (o) => ({ method: "POST", path: edit(o), body: { party_size: 3 } }), { ...opts, settle: 2500 })
  await step("kurz zrušení (→ Medusa)", early, (o) => ({ method: "POST", path: cancel(o), body: {} }), { ...opts, settle: 2500 })

  // Záměrná odchylka: přihlášený zákazník s NEOVĚŘENÝM e-mailem rezervace.
  const c = await customer("neovereny")
  const foreign = await reservation(freeTerm, c.email)
  const ra = await call(A, { method: "POST", path: edit(foreign, ""), body: { party_size: 1 }, token: c.token })
  const rb = await call(B, { method: "POST", path: edit(foreign, ""), body: { party_size: 1 }, token: c.token })
  const ok = ra.status !== 404 && rb.status === 404
  ok ? pass++ : (fail++, failures.push({ label: "kurz neověřený e-mail", d: [`Medusa ${ra.status}, Rust ${rb.status}`] }))
  log(`  ${ok ? "✓" : "✗"} kurz cizí rezervace přes neověřený e-mail: Medusa ${ra.status} (díra), Rust ${rb.status} (záměrná odchylka)`)
  await q("update customer set metadata = coalesce(metadata, '{}'::jsonb) || '{\"email_verified\": true}' where email = $1", [c.email])
  const rv = await call(B, { method: "POST", path: edit(foreign, ""), body: { party_size: 1 }, token: c.token })
  const ok2 = rv.status !== 404
  ok2 ? pass++ : (fail++, failures.push({ label: "kurz ověřený e-mail", d: [`Rust ${rv.status}`] }))
  log(`  ${ok2 ? "✓" : "✗"} kurz rezervace přes ověřený e-mail: Rust ${rv.status}`)
})

// ── úprava objednávky zákazníkem (kontext, mini obchod, chyby, zrušení) ─────────
scenario("edit", async () => {
  const pair = await twins("pickup", "a")
  for (const o of pair) o.lines = await lines(o)
  const g = (o, q = "") => `/store/orders/${o.id}/guest-edit?token=${o.token}${q}`
  await step("edit kontext (host)", pair, (o) => ({ path: g(o) }), { compareDb: false })
  await step("edit kontext špatný token", pair, (o) => ({ path: `/store/orders/${o.id}/guest-edit?token=abc` }), { compareDb: false })
  await step("edit kontext (přihlášený)", pair, (o) => ({ path: `/store/orders/${o.id}/edit`, token: o.customer }), { compareDb: false })
  await step("edit kontext bez přihlášení", pair, (o) => ({ path: `/store/orders/${o.id}/edit` }), { compareDb: false })
  await step("edit mini obchod", pair, (o) => ({ path: `/store/orders/${o.id}/guest-edit/catalog?token=${o.token}` }), { compareDb: false })
  await step("edit mini obchod výměna", pair, (o) => ({ path: `/store/orders/${o.id}/guest-edit/catalog?token=${o.token}&swap=${o.lines[0].id}` }), { compareDb: false })
  // Dokumenty k objednávce (potvrzení, OP a poučení ve verzi objednávky, faktury, protokoly).
  await step("documents (token)", pair, (o) => ({ path: `/store/orders/${o.id}/documents?token=${o.token}` }))
  await step("documents (vlastník)", pair, (o) => ({ path: `/store/orders/${o.id}/documents`, token: o.customer }))
  await step("documents bez přístupu", pair, (o) => ({ path: `/store/orders/${o.id}/documents` }))
  await step("edit neplatné tělo", pair, (o) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, actions: [] } }))
  await step("edit stejné provedení", pair, (o) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, dry_run: true, actions: [{ type: "swap", item_id: o.lines[0].id, variant_id: o.lines[0].variant_id }] } }))
  await step("edit zrušit (nic rozpracovaného)", pair, (o) => ({ method: "DELETE", path: g(o) }))
  await step("edit náhled odebrání", pair, (o) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, dry_run: true, actions: [{ type: "remove", item_id: o.lines[0].id }] } }), { settle: 2500 })
  await step("edit náhled počtu", pair, (o) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, dry_run: true, actions: [{ type: "set_quantity", item_id: o.lines[0].id, quantity: 3 }] } }), { settle: 2500 })
  await step("edit náhled odebrání a počtu (přihlášený)", pair, (o) => ({ method: "POST", path: `/store/orders/${o.id}/edit`, token: o.customer, body: { dry_run: true, actions: [{ type: "remove", item_id: o.lines[1].id }, { type: "set_quantity", item_id: o.lines[0].id, quantity: 1 }] } }), { settle: 2500 })
  const dob = await twins("dobirka")
  for (const o of dob) o.lines = await lines(o)
  await step("edit dobírka náhled počtu", dob, (o) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, dry_run: true, actions: [{ type: "set_quantity", item_id: o.lines[0].id, quantity: 1 }] } }), { settle: 2500 })
  await step("edit dobírka náhled odebrání", dob, (o) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, dry_run: true, actions: [{ type: "remove", item_id: o.lines[1].id }] } }), { settle: 2500 })
  await step("edit dobírka kontext", dob, (o) => ({ path: g(o) }), { compareDb: false })
  // Zabalená (K odeslání) = jen výměna ve stejné ceně; vypravená = nic.
  for (const o of pair) await adminApi("PATCH", `/admin/merchant-orders/${o.id}`, { stage: "shipping" })
  await sleep(2500)
  await step("edit kontext zabaleno", pair, (o) => ({ path: g(o) }), { compareDb: false })
  await step("edit zabaleno jen výměna", pair, (o) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, actions: [{ type: "remove", item_id: o.lines[0].id }] } }))
  const shipped = await twins("dobirka")
  for (const o of shipped) await ship(o)
  await step("edit kontext vypraveno", shipped, (o) => ({ path: g(o) }), { compareDb: false })
  await step("edit vypraveno nejde", shipped, (o) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, actions: [{ type: "remove", item_id: "x" }] } }))
})

// ── změna doručení (adresa / výdejna Balíkovny) ────────────────────────────────
const addressSnap = async (o) => {
  const [row] = await q(
    `select a.first_name, a.last_name, a.company, a.address_1, a.address_2, a.city, a.postal_code, a.country_code, a.phone, a.province, a.metadata,
            a.id = $2 as same_row, (select count(*)::int from order_address x where x.id in (o.shipping_address_id, o.billing_address_id)) as rows
       from "order" o join order_address a on a.id = o.shipping_address_id where o.id = $1`,
    [o.id, o.addr0],
  )
  return { shipping_address: row ?? null }
}
/** Dvojčatům nechá v metadatech jen klíče, které mají obě (ztracené zápisy subscriberů). */
async function sameMetadataKeys(pair) {
  const metas = []
  for (const o of pair) metas.push((await q('select metadata from "order" where id = $1', [o.id]))[0].metadata ?? {})
  const common = Object.keys(metas[0]).filter((k) => k in metas[1])
  for (const [i, o] of pair.entries()) {
    const extra = Object.keys(metas[i]).filter((k) => !common.includes(k))
    if (extra.length) await q('update "order" set metadata = metadata - $2::text[] where id = $1', [o.id, extra])
  }
}

scenario("delivery", async () => {
  const pair = await twins("dobirka")
  const box = await twins("balikovna")
  for (const o of [...pair, ...box]) o.addr0 = (await q('select shipping_address_id from "order" where id = $1', [o.id]))[0].shipping_address_id
  // Medusa: subscribery `order.placed` (adresa výdejny, PDF potvrzení) přepisují metadata
  // souběžně a jeden zápis se ztratí — u každého dvojčete jiný. Výchozí stav srovnat.
  const p = (o) => `/store/orders/${o.id}/delivery`
  const opts = { snap: addressSnap }
  const home = { first_name: "Nová", last_name: "Adresa", address_1: "Dlouhá 5", city: "Brno", postal_code: "60200", phone: "+420777111222", country_code: "sk" }
  await step("delivery špatný token", pair, (o) => ({ method: "POST", path: p(o), body: { token: "abc", kind: "address", address: home } }), opts)
  await step("delivery chybí pole", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "address", address: { first_name: "X" } } }), opts)
  await step("delivery výdejna u adresy", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "balikovna", point: { zip: "11000", name: "Praha" } } }), opts)
  await step("delivery nová adresa", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "address", address: home } }), opts)
  await step("delivery adresa bez druhu", pair, (o) => ({ method: "POST", path: p(o), body: { token: o.token, address: { ...home, address_2: "byt 3", phone: "" } } }), opts)
  await step("delivery adresa u výdejny", box, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "address", address: home } }), opts)
  await step("delivery výdejna bez místa", box, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "balikovna", point: { zip: "  " } } }), opts)
  await step("delivery nová výdejna", box, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "balikovna", point: { id: "999", zip: "60200", name: "Brno 2", address: "Nádražní 1", subtype: "partner" } } }), opts)
  await step("delivery výdejna bez typu", box, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "balikovna", point: { zip: "60200", name: "Brno 2" } } }), opts)
  const shipped = await twins("dobirka")
  for (const o of shipped) {
    o.addr0 = (await q('select shipping_address_id from "order" where id = $1', [o.id]))[0].shipping_address_id
    await ship(o)
  }
  await step("delivery vypraveno", shipped, (o) => ({ method: "POST", path: p(o), body: { token: o.token, kind: "address", address: home } }), opts)
})

// ── uložení úpravy (karta bez pohybu peněz → Rust; doplatek, dobírka, odběr → Medusa) ─
/** Stav po úpravě: položky aktuální verze, souhrn, rezervace, platební kolekce. */
const editSnap = async (o) => ({
  items: await q(
    `select li.title, li.variant_id, oi.quantity, oi.unit_price, oi.fulfilled_quantity, oi.metadata
       from order_item oi join "order" o on o.id = oi.order_id and o.version = oi.version join order_line_item li on li.id = oi.item_id
      where oi.order_id = $1 and oi.deleted_at is null order by li.variant_id nulls last, oi.quantity`,
    [o.id],
  ),
  summary: (await q(`select s.totals from order_summary s join "order" o on o.id = s.order_id and o.version = s.version where s.order_id = $1 and s.deleted_at is null`, [o.id]))[0] ?? null,
  versions: (await q(`select count(distinct version)::int as n from order_item where order_id = $1`, [o.id]))[0].n,
  reservations: await q(
    `select r.inventory_item_id, r.location_id, r.quantity, r.allow_backorder, r.deleted_at is not null as deleted, li.variant_id
       from reservation_item r join order_line_item li on li.id = r.line_item_id join order_item oi on oi.item_id = li.id and oi.version = 1
      where oi.order_id = $1 order by li.variant_id, r.deleted_at is not null, r.quantity`,
    [o.id],
  ),
  payment_collections: await q(
    `select pc.status, pc.amount, pc.metadata, opc.deleted_at is not null as unlinked, pc.deleted_at is not null as deleted,
            (select count(*)::int from payment_session ps where ps.payment_collection_id = pc.id and ps.deleted_at is null) as sessions
       from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id
      where opc.order_id = $1 order by pc.created_at`,
    [o.id],
  ),
})
scenario("edit-save", async () => {
  const post = (o, body) => ({ method: "POST", path: `/store/orders/${o.id}/guest-edit`, body: { token: o.token, ...body } })
  const opts = { settle: 2500, snap: editSnap }
  // Karta: méně kusů a odebrání → rozdíl k vrácení přes žádost (Rust).
  const card = await twins("card")
  for (const o of card) o.lines = await lines(o)
  // lines[0] = 1 ks, lines[1] = 2 ks (seřazeno podle varianty).
  await step("úprava karta beze změny počtu", card, (o) => post(o, { actions: [{ type: "set_quantity", item_id: o.lines[0].id, quantity: 1 }] }), opts)
  await step("úprava karta méně kusů", card, (o) => post(o, { actions: [{ type: "set_quantity", item_id: o.lines[1].id, quantity: 1 }] }), opts)
  await step("úprava karta kontext po uložení", card, (o) => ({ path: `/store/orders/${o.id}/guest-edit?token=${o.token}` }), { compareDb: false })
  await step("úprava karta odebrání", card, (o) => post(o, { actions: [{ type: "remove", item_id: o.lines[0].id }] }), opts)
  await step("úprava karta limit úprav", card, (o) => post(o, { actions: [{ type: "set_quantity", item_id: o.lines[1].id, quantity: 1 }] }), opts)
  // Karta: víc kusů = doplatek přes ComGate (→ Medusa), pak zrušení rozpracované úpravy.
  const more = await twins("card")
  for (const o of more) o.lines = await lines(o)
  await step("úprava karta doplatek (→ Medusa)", more, (o) => post(o, { actions: [{ type: "set_quantity", item_id: o.lines[0].id, quantity: 3 }] }), opts)
  await step("úprava rozpracovaná brání další", more, (o) => post(o, { actions: [{ type: "remove", item_id: o.lines[0].id }] }), opts)
  await step("úprava zrušit rozpracovanou", more, (o) => ({ method: "DELETE", path: `/store/orders/${o.id}/guest-edit?token=${o.token}` }), opts)
  // Odběr: Medusa po potvrzení ruší autorizovanou platbu a projekt ji obnovuje (díl plateb).
  const pick = await twins("pickup")
  for (const o of pick) o.lines = await lines(o)
  await step("úprava odběr méně kusů (→ Medusa)", pick, (o) => post(o, { actions: [{ type: "set_quantity", item_id: o.lines[0].id, quantity: 1 }] }), opts)
})

// ── přísný režim (druhý Rust s ORDER_ACCESS_STRICT=1) ──────────────────────────
scenario("strict", async () => {
  if (!STRICT) return log("  (přeskočeno — chybí --strict=<url Rustu s ORDER_ACCESS_STRICT=1>)")
  const o = await order("mto", "a")
  const b = await customer("b")
  const [{ cart_id }] = await q("select cart_id from order_cart where order_id = $1", [o.id])
  const expect = async (label, base, req, status) => {
    const r = await call(base, req)
    const ok = r.status === status
    ok ? pass++ : (fail++, failures.push({ label, d: [`${r.status} ≠ ${status}: ${JSON.stringify(r.body).slice(0, 200)}`] }))
    log(`  ${ok ? "✓" : "✗"} strict · ${label} → ${r.status}`)
  }
  const ss = `/store/orders/${o.id}/self-service`
  await expect("výchozí Rust: self-service podle id", B, { path: ss }, 200)
  await expect("self-service podle id", STRICT, { path: ss }, 404)
  await expect("self-service cizí zákazník", STRICT, { path: ss, token: b.token }, 404)
  await expect("self-service vlastník", STRICT, { path: ss, token: o.customer }, 200)
  await expect("self-service s košíkem", STRICT, { path: `${ss}?cart_id=${cart_id}` }, 200)
  await expect("self-service s cizím košíkem", STRICT, { path: `${ss}?cart_id=cart_01M00000000000000000000000` }, 404)
  const notes = `/store/made-to-order/${o.id}/notes`
  await expect("výchozí Rust: deník zakázky podle id", B, { path: notes }, 200)
  await expect("deník zakázky podle id", STRICT, { path: notes }, 401)
  await expect("deník zakázky s tokenem", STRICT, { path: `${notes}?token=${o.token}` }, 200)
  await expect("deník zakázky vlastník", STRICT, { path: notes, token: o.customer }, 200)
  await expect("deník zakázky cizí zákazník", STRICT, { path: notes, token: b.token }, 401)
  await expect("zpráva bez tokenu", STRICT, { method: "POST", path: notes, body: { text: "x (rs-ow)" } }, 401)
  await expect("zpráva s tokenem v těle", STRICT, { method: "POST", path: notes, body: { text: "Přísný režim (rs-ow)", token: o.token } }, 201)
  await expect("doplatek podle id", STRICT, { path: `/store/made-to-order/${o.id}/balance` }, 401)
  await expect("doplatek s tokenem", STRICT, { path: `/store/made-to-order/${o.id}/balance?token=${o.token}` }, 200)
  await expect("dotaz na doplatek podle id", STRICT, { method: "POST", path: `/store/made-to-order/${o.id}/reconcile-balance`, body: {} }, 401)
  await expect("dotaz na doplatek vlastník", STRICT, { method: "POST", path: `/store/made-to-order/${o.id}/reconcile-balance`, body: {}, token: o.customer }, 200)
  await expect("fotky k objednávce bez tokenu", STRICT, { method: "POST", path: "/store/made-to-order/media", body: { order_id: o.id, files: [{ filename: "a.jpg", mime_type: "image/jpeg", data: PHOTO }] } }, 401)
  await expect("fotky k objednávce s tokenem", STRICT, { method: "POST", path: "/store/made-to-order/media", body: { order_id: o.id, token: o.token, files: [{ filename: "a.jpg", mime_type: "image/jpeg", data: PHOTO }] } }, 200)
})

// ── zrušení zakázky zákazníkem (díl „claims“) ─────────────────────────────────────
scenario("mto-cancel", async () => {
  const pair = await twins("mto", "a")
  const p = (o) => `/store/made-to-order/${o.id}`
  await step("zakázka náhled zrušení bez tokenu", pair, (o) => ({ path: `${p(o)}/cancellation` }), { compareDb: false })
  await step("zakázka náhled zrušení", pair, (o) => ({ path: `${p(o)}/cancellation?token=${o.token}` }), { compareDb: false })
  await step("zakázka zrušit bez potvrzení", pair, (o) => ({ method: "POST", path: `${p(o)}/cancel?token=${o.token}`, body: {} }))
  await step("zakázka zrušit", pair, (o) => ({ method: "POST", path: `${p(o)}/cancel?token=${o.token}`, body: { confirm: true, reason: "Rozmyslel jsem si to (rs-ow)." } }), { settle: 3000 })
  await step("zakázka zrušit podruhé", pair, (o) => ({ method: "POST", path: `${p(o)}/cancel`, body: { confirm: true, token: o.token } }))
  await step("zakázka náhled po zrušení", pair, (o) => ({ path: `${p(o)}/cancellation?token=${o.token}` }), { compareDb: false })
})

// ── zakázka v objednávce s dalším zbožím, stav zakázek (díl „returns“) ────────────
scenario("mto-mixed", async () => {
  const pair = await twins("mto-mixed", "a")
  const p = (o) => `/store/made-to-order/${o.id}`
  await step("smíšená: stav zakázek (balance)", pair, (o) => ({ path: `${p(o)}/balance?token=${o.token}` }), { compareDb: false })
  await step("smíšená: náhled zrušení", pair, (o) => ({ path: `${p(o)}/cancellation?token=${o.token}` }), { compareDb: false })
  await step("smíšená: zrušit zakázku (úprava objednávky)", pair, (o) => ({ method: "POST", path: `${p(o)}/cancel?token=${o.token}`, body: { confirm: true, reason: "Jen zakázku ne (rs-ow)." } }), { settle: 4000 })
  await step("smíšená: stav zakázek po zrušení", pair, (o) => ({ path: `${p(o)}/balance?token=${o.token}` }), { compareDb: false })
})

scenario("mto-balance", async () => {
  const pair = await twins("mto", "a")
  await step("zakázka: stav zakázek (balance)", pair, (o) => ({ path: `/store/made-to-order/${o.id}/balance?token=${o.token}` }), { compareDb: false })
})

// ── hlavní běh ─────────────────────────────────────────────────────────────────
for (const s of scenarios) {
  if (ONLY && !ONLY.split(",").some((o) => s.name.includes(o))) continue
  log(`▶ ${s.name}`)
  try {
    await s.fn()
  } catch (e) {
    fail++
    failures.push({ label: s.name, d: [e.stack ?? String(e)] })
    log(`  ✗ ${s.name}: ${e.message}`)
  }
}
log(`\norder-writes-check: ${pass}/${pass + fail} shodně`)
fs.mkdirSync(path.resolve(here, "../target"), { recursive: true })
fs.writeFileSync(path.resolve(here, "../target/order-writes-check.json"), JSON.stringify({ pass, fail, failures, stamp: STAMP }, null, 2))
await db.end()
process.exit(fail ? 1 : 0)
