// Pokladna: stejné scénáře proti Meduse (A) a Rustu (B), porovná se každá odpověď
// a výsledný stav v databázi (objednávka, položky, platby, rezervace, akce, notifikace,
// e-maily a volání služeb, které dorazily na mock).
//
//   node backend-rs/tools/checkout-db.mjs        # kopie DB eshop → eshop_checkout
//   node backend-rs/tools/checkout-stack.mjs     # mock :9319 + vlastní Medusa :9318
//   <Rust :9308 nad eshop_checkout s rustEnv z checkout-stack.mjs>
//   node backend-rs/tools/checkout-check.mjs [--only=comgate] [--verbose] [--dump]
//
// Proč vlastní Medusa (stejný kód jako :9000): sdílená :9000 nemá přístup ke ComGate
// (relace ComGate by nešla založit vůbec) a e-maily posílá na :8000, ne na mock.
// Vlastní instance běží nad kopií DB, takže druhá Medusa nepřepne poskytovatele
// plateb ostatním agentům. Nic skutečného se nevolá — `guard.cjs` přesměruje vše ven.
//
// Testovací data mají předponu CKOUT a na konci se smažou (výrobky, akce, zákazníci);
// objednávky a košíky zůstanou v kopii DB (`checkout-db.mjs` ji vytvoří znovu).

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || "").split("=").slice(1).join("=") || d
const A = arg("a", "http://localhost:9318")
const B = arg("b", "http://localhost:9308")
const MOCK = arg("mock", "http://127.0.0.1:9319")
const DB = arg("db", "postgres://eshop:eshop-local@127.0.0.1:55432/eshop_checkout")
const ONLY = arg("only", "")
const VERBOSE = process.argv.includes("--verbose")
if (!/_(checkout|test)$/.test(new URL(DB).pathname)) throw new Error("checkout-check běží jen nad kopií databáze (…_checkout).")

const modules = [path.resolve(here, "../../backend/node_modules/.pnpm"), path.resolve(here, "../../../../ValeEcom-v2/backend/node_modules/.pnpm")].find((p) => fs.existsSync(p))
const pgDir = fs.readdirSync(modules).filter((d) => /^pg@\d/.test(d)).sort().pop()
const { Client } = createRequire(path.join(modules, pgDir, "node_modules/pg/package.json"))("pg")
const db = new Client({ connectionString: DB })
await db.connect()
const q = async (sql, params = []) => (await db.query(sql, params)).rows
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── HTTP ──────────────────────────────────────────────────────────────────────────
const admin = (await (await fetch(`${A}/auth/user/emailpass`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "admin@localhost.test", password: "local-admin-123" }),
})).json()).token
const adm = async (method, p, body, base = A) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
  const t = await r.text()
  let j; try { j = JSON.parse(t) } catch { j = t }
  if (r.status >= 400) throw new Error(`admin ${method} ${p} → ${r.status} ${t.slice(0, 300)}`)
  return j
}
const PK = (await q(`select token from api_key where type = 'publishable' and title = 'Webshop' and revoked_at is null limit 1`))[0].token
const call = async (base, method, p, { body, token, pk = true, form } = {}) => {
  const h = {}
  if (body !== undefined) h["content-type"] = "application/json"
  if (form !== undefined) h["content-type"] = "application/x-www-form-urlencoded"
  if (pk) h["x-publishable-api-key"] = PK
  if (token) h.authorization = `Bearer ${token}`
  const r = await fetch(base + p, { method, headers: h, body: form ?? (body === undefined ? undefined : JSON.stringify(body)) })
  const text = await r.text()
  let json
  try { json = JSON.parse(text) } catch { json = text }
  return { status: r.status, engine: r.headers.get("x-engine") ?? "medusa", body: json }
}
const mock = async (p, body) => (await fetch(MOCK + p, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) })).json()

// Vedlejší účinky, které Rust zatím nedělá (zůstávají v Meduse — viz README, „Pokladna“).
// Porovnání je vynechá a vypíše jejich počet zvlášť.
const SKIPPED_ROUTES = []
// Kurzy ČNB si oba backendy drží v paměti 6 h — volání závisí na tom, kdo se ptal dřív.
// Vykreslení PDF ve storefrontu volá jen Rust (Medusa kreslí sama) — PDF se porovnávají
// zvlášť textem z úložiště (`pdfs` níž).
const CACHED = (x) => (x.route ?? "").startsWith("GET /ext/www.cnb.cz") || (x.route ?? "").startsWith("POST /ext/identity.idoklad.cz") || x.route === "POST /api/internal/pdf/render"
const SKIPPED = (x) => SKIPPED_ROUTES.some((r) => (x.route ?? "").startsWith(r))

// Podepsané odkazy (samoobsluha objednávky, doplatek) — HMAC id objednávky tajemstvím z backend/.env.
const backendEnv = Object.fromEntries(fs.readFileSync(path.resolve(here, "../../backend/.env"), "utf8").split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]))
const SIGN_SECRET = backendEnv.JWT_SECRET || backendEnv.COOKIE_SECRET || "supersecret"
const { createHmac, createHash } = await import("node:crypto")
const signed = (purpose, id) => createHmac("sha256", SIGN_SECRET).update(`${purpose}:${id}`).digest("hex").slice(0, 32)
const badTokens = []
const checkTokens = (s) => {
  for (const m of s.matchAll(/\/(order|made-to-order)\/(order_[0-9A-Z]+)\/([a-z-]+)\?token=([0-9a-f]{32})/g)) {
    const purpose = m[1] === "made-to-order" ? "balance" : "order-access"
    if (signed(purpose, m[2]) !== m[4]) badTokens.push(m[0])
  }
}
// PDF dokladů z místního R2 (soubor = sha256 klíče) → text.
const { pdfText } = await import("./pdf-text.mjs")
const R2_DIR = [path.resolve(here, "../../local/.data/r2"), path.resolve(here, "../../../../ValeEcom-v2/local/.data/r2")].find((p) => fs.existsSync(p))
const pdfOf = async (key, scrub = []) => {
  if (!key || !R2_DIR) return null
  const file = path.join(R2_DIR, "eshop-private", "o", createHash("sha256").update(key).digest("hex"))
  if (!fs.existsSync(file)) return { missing: key }
  // Řádky seřazené: pořadí položek objednávky Medusa neurčuje (fyzické pořadí řádků,
  // viz README „Pořadí položek“), takže i v PDF může být jiné — obsah se porovná celý.
  // Datum a čas zalomené do slov („ 5.| 12.| 2026| 11:48)“) se normalizují celé.
  let joined = (await pdfText(fs.readFileSync(file))).join("|")
  for (const code of scrub) joined = joined.replaceAll(`${code.slice(0, 4)} ${code.slice(4)}`, "<kód>").replaceAll(code, "<kód>")
  joined = joined.replace(/gv_[0-9A-Z]{26}/g, "<gv>").replace(/\b01[0-9A-HJKMNP-TV-Z]{24}\b/g, "<ulid>").replace(/token=[0-9a-f]{32}/g, "token=<podpis>")
    .replace(/ ?\d{1,2}\.\| ?\d{1,2}\.\| ?\d{4}\| ?\d{1,2}:\d{2}/g, " <datum>")
    // čas vystavení zalomený jinak (A a B běží v jiné minutě)
    .replace(/\b\d{1,2}:\d{2}\b/g, "<hh:mm>")
  // Po slovech: zalomení řádku závisí na šířce čísla objednávky (proporcionální písmo).
  return joined.split(/[|\s]+/).filter(Boolean).sort().join(" ")
}

// ── normalizace ───────────────────────────────────────────────────────────────────
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
const ID = /\b(cart|caliadj|casmadj|promo|proappmet|cali|casm|caaddr|cus|pay_col|payses|pay|capt|order|ordli|orditem|ordaddr|ordsm|ordspmv|ordsum|ordtrx|ordliadj|ordlitxl|ordsmadj|ordsmtxl|ordercart|orderpromo|ordpay|capaycol|resitem|noti|ae|acchld|cusacchldr|ilev|prodord|prodpayreq|gv|gvred|em_mock|procamp|probudg|prorul|prorulval|proappmet|ref|ordchg|ordchact|claim|retreq|crsres|crspayreq|ordcl|ordch)_[0-9A-Za-z_]+\b/g
const TRANS = /\bMOCK-\d{4}-[0-9A-Z]{4}\b/g
// Rozdíly, které nejsou chybou: otisk PDF (obsah nese datum a číslo objednávky — PDF se
// porovnávají textem, `pdfs`), čas „teď“ v textech, pořadové číslo objednávky.
const IGNORE_KEYS = new Set(["confirmation_pdf_sha256", "lastCheckedAt", "createdAt", "collected_at", "display_id", "created", "created_label"])
const normalizer = () => {
  const map = new Map()
  const id = (m) => {
    if (!map.has(m)) map.set(m, `<${m.split(/_|-/)[0]}#${map.size}>`)
    return map.get(m)
  }
  const canon = (x) => {
    if (Array.isArray(x)) return x.map(canon)
    if (x && typeof x === "object") return Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])]))
    if (typeof x === "string") {
      if (ISO.test(x)) return ""
      let y = x.replace(ID, "").replace(TRANS, "").replace(/\b01[0-9A-HJKMNP-TV-Z]{24}\b/g, "")
      for (const vc of dynCodes) y = y.replaceAll(vc, "").replaceAll(`${vc.slice(0, 4)} ${vc.slice(4)}`, "")
      return y.replace(/DIKY-[A-Z0-9]{6}/g, "")
    }
    return x
  }
  const shape = (v) => JSON.stringify(canon(v))
  const norm = (v, k = "") => {
    if (Array.isArray(v)) {
      const sorted = v.every((x) => x && typeof x === "object") ? [...v].sort((a, b) => shape(a).localeCompare(shape(b))) : v
      return sorted.map((x) => norm(x))
    }
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).filter((key) => !IGNORE_KEYS.has(key)).sort().map((key) => [key, norm(v[key], key)]))
    if (typeof v === "string") {
      if (ISO.test(v)) return "<čas>"
      // číslo objednávky na faktuře iDokladu (pořadové číslo se mezi A a B liší)
      if ((k === "OrderNumber" || k === "VariableSymbol") && /^\d+$/.test(v)) return "<n>"
      if (k === "token" && /^[0-9a-f]{32}$/.test(v)) return "<podpis>"
      checkTokens(v)
      v = v.replace(/%2F/g, "/").replace(/([?&])token=[0-9a-f]{32}/g, "$1token=<podpis>").replace(/(objednavka|objednavky|zakazky)-\d+/g, "$1-<n>").replace(/-[0-9a-f]{16}\.pdf/g, "-<sha>.pdf")
        .replace(/-[0-9A-HJKMNP-TV-Z]{26}\.pdf/g, "-<ulid>.pdf").replace(/X-Amz-(Date|Signature|Credential)=[^&"]+/g, "X-Amz-$1=<…>")
      for (const vc of [fx.voucherA, fx.voucherB]) if (vc) v = v.replaceAll(vc, "<poukaz>")
      for (const vc of dynCodes) v = v.replaceAll(vc, "<kód>").replaceAll(`${vc.slice(0, 4)} ${vc.slice(4)}`, "<kód>")
      v = v.replace(/DIKY-[A-Z0-9]{6}/g, "DIKY-<kód>").replace(/(poukaz(?:-k-tisku)?|pozvanka)-[0-9a-f]{8}\.pdf/g, "$1-<sha8>.pdf")
      // Výpis poukazů objednávky (zpráva majitelce): pořadí řádků = fyzické pořadí položek
      // objednávky, které neurčuje ani Medusa — porovná se jako množina.
      if (k === "description" && v.split("\n").length > 1 && v.split("\n").every((l) => l.startsWith("<kód> · "))) v = v.split("\n").sort().join("\n")
      return v.replace(ID, id).replace(TRANS, id).replace(/\b01[0-9A-HJKMNP-TV-Z]{24}\b/g, (m) => id(m).replace(/^<01[0-9A-Z]+#/, "<ulid#")).replace(/ckout-\d+-[ab]/g, "ckout-<run>").replace(/#\d{2,}/g, "#<n>")
        .replace(/\d{1,2}\. \d{1,2}\. \d{4} \d{1,2}:\d{2}/g, "<datum>")
    }
    return v
  }
  return norm
}
// Záměrná odchylka (chyba Medusy): souběžné subscribery přepisují celá metadata objednávky —
// faktura iDoklad načte objednávku dřív, než `order-placed-email` uloží adresu PDF potvrzení,
// a pak metadata zapíše celá znovu → odkaz na PDF potvrzení se ztratí (závisí na časování).
// Rust zapisuje metadata sloučením (`||`), nic neztratí. Počítá se zvlášť.
const RACE = /metadata.(confirmation_pdf_(key|url)|idoklad_invoice_pdf_url): A=undefined  B=/
let raceDiffs = 0
const withoutRace = (d) => {
  const kept = d.filter((l) => !RACE.test(l))
  raceDiffs += d.length - kept.length
  return kept
}
const diff = (x, y, p = "") => {
  if (JSON.stringify(x) === JSON.stringify(y)) return []
  if (x && y && typeof x === "object" && typeof y === "object" && Array.isArray(x) === Array.isArray(y)) {
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((k) => diff(x[k], y[k], `${p}.${k}`))
  }
  return [`${p}: A=${JSON.stringify(x)?.slice(0, 250)}  B=${JSON.stringify(y)?.slice(0, 250)}`]
}

// ── testovací data ────────────────────────────────────────────────────────────────
const RUN = Date.now()
// Kódy poukazů koupených ve scénáři (náhodné v A i v B) — normalizace je nahradí.
const dynCodes = new Set()
const created = { products: [], promotions: [], customers: [], vouchers: [] }
const region = Object.fromEntries((await q(`select r.id, rc.iso_2 from region r join region_country rc on rc.region_id = r.id where r.deleted_at is null`)).map((r) => [r.iso_2, r.id]))
const CZ = region.cz, SK = region.sk
const so = Object.fromEntries((await q(`select so.id, t.code from shipping_option so join shipping_option_type t on t.id = so.shipping_option_type_id where so.deleted_at is null`)).map((r) => [r.code, r.id]))
const sc = (await q(`select sales_channel_id from publishable_api_key_sales_channel l join api_key k on k.id = l.publishable_key_id where k.token = $1`, [PK]))[0]?.sales_channel_id
const stockLocation = (await q(`select stock_location_id from sales_channel_stock_location where sales_channel_id = $1 and deleted_at is null limit 1`, [sc]))[0]?.stock_location_id
const profile = (await q(`select id from shipping_profile where deleted_at is null order by created_at limit 1`))[0]?.id

// ComGate musí být v regionech (lokální data ho nemají — Medusa bez přístupu ho nezná).
for (const [rid, list] of [[CZ, ["pp_system_default", "pp_osobni-odber_pickup", "pp_dobirka_ceska-posta", "pp_comgate_comgate"]], [SK, ["pp_system_default", "pp_osobni-odber_pickup", "pp_comgate_comgate"]]]) {
  await adm("POST", `/admin/regions/${rid}`, { payment_providers: list })
}

const product = async (name, { metadata = {}, manage = false, backorder = true, stock = null, czk = 500, eur = 20 } = {}) => {
  const { product: p } = await adm("POST", "/admin/products", {
    title: `CKOUT ${name} ${RUN}`, handle: `ckout-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${RUN}`, status: "published",
    metadata, shipping_profile_id: profile, sales_channels: [{ id: sc }], options: [{ title: "Velikost", values: ["Jedna"] }],
    variants: [{ title: "Jedna", options: { Velikost: "Jedna" }, manage_inventory: manage, allow_backorder: backorder,
      prices: [{ amount: czk, currency_code: "czk" }, { amount: eur, currency_code: "eur" }] }],
  })
  created.products.push(p.id)
  const v = p.variants[0]
  const inv = (await q(`select inventory_item_id from product_variant_inventory_item where variant_id = $1 and deleted_at is null`, [v.id]))[0]?.inventory_item_id
  if (stock !== null) {
    const has = (await q(`select 1 from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null`, [inv, stockLocation])).length
    if (has) await adm("POST", `/admin/inventory-items/${inv}/location-levels/${stockLocation}`, { stocked_quantity: stock })
    else await adm("POST", `/admin/inventory-items/${inv}/location-levels`, { location_id: stockLocation, stocked_quantity: stock })
  }
  return { product: p.id, variant: v.id, inv }
}

const fx = {}
fx.plain = await product("Hrnek", { metadata: { glaze: "modrá", shipping_class: "male" }, czk: 640, eur: 26 })
fx.second = await product("Talir", { metadata: { glaze: "bílá" }, czk: 380, eur: 15 })
fx.stocked = await product("Skladem", { manage: true, backorder: false, stock: 50, czk: 210, eur: 9 })
fx.backorder = await product("Na objednavku", { manage: true, backorder: true, stock: 0, czk: 330, eur: 13 })
fx.limited = await product("Posledni kus", { manage: true, backorder: false, stock: 1, czk: 150, eur: 6 })
fx.mto = await product("Zakazka", { metadata: { made_to_order: true }, czk: 2000, eur: 80 })
fx.voucherProduct = await product("Poukaz", { metadata: { gift_voucher: true }, czk: 1000, eur: 40 })
fx.courseTerm = `01CK${String(RUN).padStart(22, "0").slice(-22)}`.replace(/[ILOU]/g, "0")
await q(`insert into course_term (id, title, location, starts_at, duration_minutes, capacity, price_single, raw_price_single, price_two, raw_price_two, status, volume_pricing_enabled)
         values ($1, $2, 'Dílna, Ulice 1', now() + interval '12 days', 180, 20, 900, '{"value":"900","precision":20}', 1600, '{"value":"1600","precision":20}', 'published', false)`, [fx.courseTerm, `CKOUT kurz ${RUN}`])
await q(`insert into product_production_profile (id, product_id, enabled, default_deposit_percentage, production_time_min_days, production_time_max_days, specification_required, allow_full_prepayment, contact_customer_after_order, allow_final_price_adjustment)
         values ($1, $2, true, 30, 14, 28, false, true, false, false)`, [`pprof_ckout_${RUN}`, fx.mto.product])
const code = (s) => `CKOUT${RUN}${s}`
const promotion = async (c, application_method, extra = {}) => {
  const { promotion: p } = await adm("POST", "/admin/promotions", { code: c, type: "standard", status: "active", is_automatic: false, application_method, ...extra })
  created.promotions.push(p.id)
  return p
}
await promotion(code("PCT"), { type: "percentage", target_type: "order", allocation: "across", value: 10 })
await promotion(code("LIM"), { type: "fixed", target_type: "order", allocation: "across", value: 50, currency_code: "czk" }, { limit: 100 })
const registerCustomer = async (tag) => {
  const email = `ckout-${RUN}-${tag}@localhost.test`
  const reg = (await call(A, "POST", "/auth/customer/emailpass/register", { body: { email, password: "secret123" }, pk: false })).body.token
  const c = await call(A, "POST", "/store/customers", { token: reg, body: { email, first_name: "Ck", last_name: "Out", phone: "+420777111222" } })
  created.customers.push(c.body.customer.id)
  const login = (await call(A, "POST", "/auth/customer/emailpass", { body: { email, password: "secret123" }, pk: false })).body.token
  return { email, token: login, id: c.body.customer.id }
}
const cust = { a: await registerCustomer("a"), b: await registerCustomer("b") }
const voucher = async () => {
  const v = (await adm("POST", "/admin/gift-vouchers", {
    kind: "physical", value: 5000, valid_until: new Date(Date.now() + 90 * 864e5).toISOString().slice(0, 10),
    buyer_name: `CKOUT ${RUN}`, payment: "cash", paid: true, send: false,
  })).gift_voucher
  created.vouchers.push(v.id)
  return v.code
}

console.log(`A=${A}  B=${B}  běh ${RUN}`)

// ── scénáře ───────────────────────────────────────────────────────────────────────
const ADDR = { first_name: "Jana", last_name: "Nováková", address_1: "Na Příkopě 1", city: "Praha", country_code: "cz", postal_code: "11000", phone: "+420777000111" }
const ADDR_SK = { first_name: "Ján", last_name: "Kováč", address_1: "Hlavná 2", city: "Bratislava", country_code: "sk", postal_code: "81101", phone: "+421900000111" }

const ctx = (base, side) => {
  const steps = []
  const c = {
    side, base, cart: null, order: null, pc: null, sess: null,
    email: `ckout-${RUN}-${side}@localhost.test`,
    customer: cust[side],
    async req(step, method, p, opts = {}) {
      const res = await call(opts.base ?? base, method, p, opts)
      steps.push({ step, res })
      return res
    },
    async create(region_id = CZ, meta = { locale: "cs", country_code: "cz" }, token) {
      const r = await c.req("create", "POST", "/store/carts", { body: { region_id, metadata: meta }, token })
      c.cart = r.body?.cart?.id
      return r
    },
    add: (variant_id, quantity = 1, metadata = {}) => c.req(`add ${variant_id === fx.mto.variant ? "zakázka" : ""}`, "POST", `/store/carts/${c.cart}/line-items-custom`, { body: { variant_id, quantity, metadata } }),
    details: (addr = ADDR, token) => c.req("adresa", "POST", `/store/carts/${c.cart}`, { body: { email: token ? undefined : c.email, shipping_address: addr, billing_address: addr }, token }),
    ship: (option, data = {}) => c.req(`doprava ${option}`, "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so[option], data } }),
    async collection(token) {
      const r = await c.req("payment-collection", "POST", "/store/payment-collections", { body: { cart_id: c.cart }, token })
      c.pc = r.body?.payment_collection?.id
      return r
    },
    async session(provider_id, data, token) {
      const r = await c.req(`relace ${provider_id}`, "POST", `/store/payment-collections/${c.pc}/payment-sessions`, { body: { provider_id, ...(data ? { data } : {}) }, token })
      const ss = r.body?.payment_collection?.payment_sessions ?? []
      c.sess = ss[ss.length - 1]
      return r
    },
    comgateData: (extra = {}) => ({ cart_id: c.cart, method: "CARD_CZ_CSOB_2", email: c.email, first_name: "Jana", last_name: "Nováková", country_code: "cz",
      billing_city: "Praha", billing_street: "Na Příkopě 1", billing_postal_code: "11000", shipping_city: "Praha", shipping_street: "Na Příkopě 1",
      shipping_postal_code: "11000", delivery: "HOME_DELIVERY", lang: "cs", ...extra }),
    trans: () => c.sess?.data?.transId,
    async complete(step = "complete", token) {
      const r = await c.req(step, "POST", `/store/carts/${c.cart}/complete`, { token })
      if (r.body?.order?.id) c.order = r.body.order.id
      return r
    },
    hook: (body, step = "oznámení ComGate") => c.req(step, "POST", "/hooks/payment/pp_comgate_comgate", { body, pk: false }),
    getCart: (step = "GET košík") => c.req(step, "GET", `/store/carts/${c.cart}?fields=*payment_collection,*payment_collection.payment_sessions,*items,+total`),
    steps,
  }
  return c
}

const scenarios = []
const scenario = (name, fn, opts = {}) => scenarios.push({ name, fn, ...opts })

scenario("host CZK, osobní odběr, platba při vyzvednutí", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 2); await c.details(); await c.ship("personal-pickup")
  await c.req("poskytovatelé", "GET", `/store/payment-providers?region_id=${CZ}`)
  await c.collection(); await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.complete()
  await c.complete("complete znovu (idempotence)")
})
scenario("přihlášený CZK, Česká pošta na adresu, dobírka s doběrečným", async (c) => {
  const t = c.customer.token
  await c.create(CZ, { locale: "cs", country_code: "cz" }, t); await c.add(fx.plain.variant, 1); await c.add(fx.second.variant, 1)
  await c.details(ADDR, t); await c.ship("cp-address")
  await c.req("payment-choice dobírka", "POST", `/store/carts/${c.cart}/payment-choice`, { body: { provider_id: "pp_dobirka_ceska-posta" }, token: t })
  await c.collection(t); await c.session("pp_dobirka_ceska-posta", undefined, t); await c.getCart(); await c.complete("complete", t)
})
scenario("dobírka do Balíkovny odmítnuta + doběrečné bez dobírky", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("balikovna", { id: "balikovna" })
  await c.collection(); await c.session("pp_dobirka_ceska-posta"); await c.complete("complete (Balíkovna + dobírka)")
  await c.session("pp_osobni-odber_pickup"); await c.getCart("košík po přepnutí platby")
})
scenario("host CZK, Balíkovna, ComGate zaplaceno → dokončení z obchodu", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 1); await c.add(fx.stocked.variant, 3); await c.details(); await c.ship("balikovna", { id: "balikovna" })
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData({ delivery: "PICKUP" }))
  await c.complete("complete před zaplacením (pending)")
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.req("payment-status po zaplacení", "GET", `/store/carts/${c.cart}/payment-status`)
  await c.complete("complete po zaplacení")
})
scenario("ComGate zaplaceno → oznámení dokončí košík, opakované oznámení nic nezdvojí", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("cp-address")
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.hook({ transId: c.trans(), status: "PAID" })
  await c.hook({ transId: c.trans(), status: "PAID" }, "oznámení znovu")
  const o = (await q(`select order_id from order_cart where cart_id = $1`, [c.cart]))[0]
  c.order = o?.order_id
  await c.complete("complete po oznámení")
})
scenario("ComGate zrušeno: oznámení, dokončení odmítnuto", async (c) => {
  await c.create(); await c.add(fx.second.variant, 1); await c.details(); await c.ship("cp-address")
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "CANCELLED", paymentErrorReason: "NO_FUNDS" })
  await c.hook({ transId: c.trans(), status: "CANCELLED" })
  await c.complete("complete po zrušení")
  await c.req("payment-status", "GET", `/store/carts/${c.cart}/payment-status`)
})
scenario("ComGate podvržené oznámení (cizí secret, neznámá transakce)", async (c) => {
  await c.create(); await c.add(fx.second.variant, 1); await c.details(); await c.ship("cp-address")
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData())
  await c.hook({ transId: c.trans(), status: "PAID", secret: "spatne" }, "špatný secret")
  await c.hook({ transId: "NEZNAMA-1", status: "PAID" }, "neznámá transakce")
  await c.hook({ transId: c.trans(), status: "PAID", price: 1 }, "rozpor v ceně z těla")
  await c.hook({ status: "PAID" }, "bez transId")
})
// Záměrná odchylka (bezpečnost): ComGate ověřeně hlásí PAID, ale jinou částku než relace.
// Medusa zachytí, co brána řekla, a dokončí objednávku i s nedoplatkem; Rust nic
// nezachytí (400 „nepatří nám“) a objednávka nevznikne. Počítá se zvlášť.
scenario("ComGate zaplaceno, ale jiná částka než relace (záměrná odchylka)", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("cp-address")
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID", price: 100 })
  await c.hook({ transId: c.trans(), status: "PAID" })
  c.order = (await q(`select order_id from order_cart where cart_id = $1`, [c.cart]))[0]?.order_id
}, { expectedDiff: true })
scenario("EUR (Slovensko), ComGate zaplaceno", async (c) => {
  await c.create(SK, { locale: "sk", country_code: "sk" }); await c.add(fx.plain.variant, 1); await c.details(ADDR_SK); await c.ship("cp-address-sk")
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData({ country_code: "sk", lang: "sk" }))
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.complete()
})
scenario("dárkový poukaz kryje vše (0 Kč) → systémová platba", async (c) => {
  const v = c.side === "a" ? fx.voucherA : fx.voucherB
  await c.create(); await c.add(fx.second.variant, 1); await c.details(); await c.ship("personal-pickup")
  await c.req("poukaz", "POST", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [v] } })
  await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.session("pp_system_default"); await c.complete()
})
scenario("systémová platba u nenulového košíku odmítnuta", async (c) => {
  await c.create(); await c.add(fx.second.variant, 1); await c.details(); await c.ship("personal-pickup")
  await c.collection(); await c.session("pp_system_default")
})
scenario("akce s limitem použití + procentní kód", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 2); await c.details(); await c.ship("personal-pickup")
  await c.req("kód", "POST", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [code("LIM")] } })
  await c.collection(); await c.session("pp_osobni-odber_pickup")
  await c.req("druhý kód po relaci (přepočet kolekce)", "POST", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [code("PCT")] } })
  await c.getCart("košík po změně součtu")
  await c.session("pp_osobni-odber_pickup"); await c.complete()
})
scenario("výrobek na objednávku (backorder) + skladem", async (c) => {
  await c.create(); await c.add(fx.backorder.variant, 2); await c.add(fx.stocked.variant, 1); await c.details(); await c.ship("personal-pickup")
  await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.complete()
})
scenario("vyprodáno mezi košíkem a dokončením", async (c) => {
  await q(`update inventory_level set stocked_quantity = 1, raw_stocked_quantity = '{"value":"1","precision":20}', reserved_quantity = 0, raw_reserved_quantity = '{"value":"0","precision":20}' where inventory_item_id = $1`, [fx.limited.inv])
  await c.create(); await c.add(fx.limited.variant, 1); await c.details(); await c.ship("personal-pickup")
  await c.collection(); await c.session("pp_osobni-odber_pickup")
  await q(`update inventory_level set stocked_quantity = 0, raw_stocked_quantity = '{"value":"0","precision":20}' where inventory_item_id = $1`, [fx.limited.inv])
  await c.complete("complete bez skladu")
})
scenario("dvakrát souběžně", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("personal-pickup")
  await c.collection(); await c.session("pp_osobni-odber_pickup")
  const [x, y] = await Promise.all([call(c.base, "POST", `/store/carts/${c.cart}/complete`), call(c.base, "POST", `/store/carts/${c.cart}/complete`)])
  c.steps.push({ step: "souběžně 1", res: x }, { step: "souběžně 2", res: y })
  c.order = x.body?.order?.id
  const n = (await q(`select count(*)::int n from order_cart where cart_id = $1`, [c.cart]))[0].n
  c.steps.push({ step: "počet objednávek košíku", res: { status: 200, body: { n } } })
})
scenario("chyby: prázdný košík, bez platby, neexistující košík, bez dopravy", async (c) => {
  await c.create(); await c.complete("prázdný")
  await c.add(fx.second.variant, 1); await c.details(); await c.complete("bez platby a dopravy")
  await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.complete("bez dopravy")
  await c.req("neexistující košík", "POST", `/store/carts/cart_NEEXISTUJE00000000000000000/complete`)
  await c.req("kolekce bez cart_id", "POST", "/store/payment-collections", { body: {} })
  await c.req("relace bez poskytovatele", "POST", `/store/payment-collections/${c.pc}/payment-sessions`, { body: {} })
  await c.req("poskytovatelé bez regionu", "GET", "/store/payment-providers")
})
scenario("míchaný košík se zakázkou: záloha + běžné zboží, ComGate", async (c) => {
  await c.create(); await c.add(fx.mto.variant, 1, { made_to_order: { pieces: [] } }); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("cp-address")
  await c.req("made-to-order-payment", "POST", `/store/carts/${c.cart}/made-to-order-payment`)
  const pc = (await q(`select payment_collection_id from cart_payment_collection where cart_id = $1`, [c.cart]))[0]?.payment_collection_id
  c.pc = pc
  await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.hook({ transId: c.trans(), status: "PAID" })
  c.order = (await q(`select order_id from order_cart where cart_id = $1`, [c.cart]))[0]?.order_id
})
scenario("čistá zakázka (doprava v doplatku), ComGate", async (c) => {
  await c.create(); await c.add(fx.mto.variant, 1, {}); await c.details(); await c.ship("cp-address")
  await c.req("made-to-order-payment", "POST", `/store/carts/${c.cart}/made-to-order-payment`)
  c.pc = (await q(`select payment_collection_id from cart_payment_collection where cart_id = $1`, [c.cart]))[0]?.payment_collection_id
  await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.complete()
})
scenario("zakázka: režim platby (záloha / celá / vlastní částka) a chyby", async (c) => {
  const mode = (step, body) => c.req(step, body ? "POST" : "GET", `/store/carts/${c.cart}/production-payment-mode`, body ? { body } : {})
  await c.create(); await mode("režim bez zakázky")
  await c.req("režim bez zakázky POST", "POST", `/store/carts/${c.cart}/production-payment-mode`, { body: { mode: "full" } })
  await c.add(fx.mto.variant, 1, { made_to_order: { specification: "modrá glazura" } }); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("cp-address")
  await mode("režim — záloha")
  await mode("celá", { mode: "full" })
  await mode("vlastní mimo rozsah", { mode: "custom", amount: 1 })
  await mode("vlastní bez částky", { mode: "custom" })
  await mode("neznámý režim", { mode: "vse" })
  await mode("vlastní 1700", { mode: "custom", amount: 1700 })
  await c.req("made-to-order-payment (vlastní)", "POST", `/store/carts/${c.cart}/made-to-order-payment`)
  await mode("záloha zpět", { mode: "deposit" })
  await c.req("made-to-order-payment (záloha)", "POST", `/store/carts/${c.cart}/made-to-order-payment`)
  await c.req("made-to-order-payment neexistující košík", "POST", `/store/carts/cart_NEEXISTUJE00000000000000000/made-to-order-payment`)
})
scenario("Balíkovna s výdejnou → doručovací adresa = výdejna, platba při vyzvednutí", async (c) => {
  await c.create(); await c.add(fx.stocked.variant, 1)
  await c.req("výdejna do metadat", "POST", `/store/carts/${c.cart}`, { body: { email: c.email, shipping_address: ADDR, metadata: { balikovna_point_id: "B1", balikovna_point_zip: "11000", balikovna_point_name: "Praha 1", balikovna_point_address: "Jindřišská 14" } } })
  await c.ship("balikovna", { id: "balikovna" })
  await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.complete()
})
scenario("dárkové poukazy koupené v košíku (elektronický + tištěný) + zboží, ComGate", async (c) => {
  await c.create(); await c.add(fx.voucherProduct.variant, 1, { slot: "a" }); await c.add(fx.voucherProduct.variant, 2, { slot: "b" }); await c.add(fx.plain.variant, 1)
  const items = (await c.getCart("košík s poukazy")).body?.cart?.items ?? []
  const lines = ["a", "b"].map((slot) => items.find((i) => i.variant_id === fx.voucherProduct.variant && i.metadata?.slot === slot)?.id)
  await c.req("poukaz elektronický", "POST", `/store/carts/${c.cart}/line-items/${lines[0]}/gift-voucher`, { body: { kind: "electronic", recipient_name: "Eva Dárková", recipient_email: `ckout-${RUN}-${c.side}-eva@localhost.test`, dedication: "Všechno nejlepší k narozeninám!" } })
  await c.req("poukaz tištěný", "POST", `/store/carts/${c.cart}/line-items/${lines[1]}/gift-voucher`, { body: { kind: "physical", recipient_name: "Petr" } })
  await c.details(); await c.ship("cp-address")
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.complete()
})
scenario("věrnostní kód po 2. zaplacené objednávce (newsletter, zapnutý automat)", async (c) => {
  const t = c.customer.token
  await q(`insert into newsletter_subscriber (id, email, source, subscribed_at, confirmed_at) values ($1, $2, 'ckout', now(), now()) on conflict do nothing`, [`nlsub_ckout_${RUN}_${c.side}`, c.customer.email])
  for (const n of [1, 2]) {
    await c.create(CZ, { locale: "cs", country_code: "cz" }, t); await c.add(fx.second.variant, 1); await c.details(ADDR, t); await c.ship("cp-address")
    await c.collection(t); await c.session("pp_comgate_comgate", c.comgateData({ email: c.customer.email }), t)
    await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
    await c.complete(`complete ${n}`, t)
    if (n === 1) await sleep(2500)
  }
}, { before: async () => setSettings({ loyalty_code: { auto_enabled: true, after_orders: 2, percentage: 12, valid_days: 30 } }), after: async () => setSettings({ loyalty_code: null }) })

// Platby mimo košík (kurz, poukaz, doplatek zakázky) — zaúčtuje oznámení ComGate.
const transOfSession = async (sid) => (await q(`select data->>'transId' t from payment_session where id = $1`, [sid]))[0]?.t
const payByHook = async (c, sid) => {
  const trans = await transOfSession(sid)
  await mock(`/__mock/comgate/${trans}`, { status: "PAID" })
  await c.hook({ transId: trans, status: "PAID" })
  // Opakované oznámení až po doběhnutí odběratelů — Medusa při dvou souběžných vystaví
  // fakturu kurzu dvakrát (závod v `ensureInvoiceForCourseReservation`), Rust je řadí za sebe.
  await sleep(3000)
  await c.hook({ transId: trans, status: "PAID" }, "oznámení znovu")
}
// Stav platby mimo košík: relace, platby, zachycení, deník, notifikace podle klíče.
const standaloneState = async (pcIds, keyLike) => ({
  sessions: await q(`select provider_id, amount, currency_code, status, authorized_at is not null as authorized, deleted_at is not null as deleted from payment_session where payment_collection_id = any($1)`, [pcIds]),
  payments: await q(`select provider_id, amount, currency_code, captured_at is not null as captured, canceled_at is not null as canceled from payment where payment_collection_id = any($1)`, [pcIds]),
  captures: await q(`select c.amount, c.created_by from capture c join payment p on p.id = c.payment_id where p.payment_collection_id = any($1) and c.deleted_at is null`, [pcIds]),
  collections: await q(`select amount, currency_code, status, captured_amount, authorized_amount, metadata from payment_collection where id = any($1)`, [pcIds]),
  activity: await q(`select kind, action, status, actor, summary, ref_type from activity_event where ref_id in (select id from payment where payment_collection_id = any($1)) order by action`, [pcIds]),
  notifications: await q(`select "to", channel, template, trigger_type, resource_type, status, idempotency_key, data from notification where idempotency_key like any($1) order by template, channel, idempotency_key`, [keyLike]),
})

scenario("kurz: rezervace s platbou online → oznámení ComGate (faktura, pozvánka, potvrzení)", async (c) => {
  await c.req("rezervace kurzu online", "POST", "/store/courses/reservations", { body: { term_id: fx.courseTerm, name: "Jana Kurzová", email: c.email, phone: "+420777000111", party_size: 2, payment_method: "online", terms_accepted: true, exception_ack: true, photo_consent: true } })
  const r = (await q(`select id, payment_session_id, payment_collection_id from course_reservation where email = $1 and term_id = $2 order by created_at desc limit 1`, [c.email, fx.courseTerm]))[0]
  await payByHook(c, r?.payment_session_id)
  c.extraState = async () => ({
    reservation: await q(`select status, payment_status, paid_at is not null as paid, payment_method, party_size, total_price, paid_amount, raw_paid_amount, amount_due, raw_amount_due, idoklad_invoice_id, idoklad_invoice_number, idoklad_pdf_url is not null as has_pdf from course_reservation where id = $1`, [r.id]),
    ...(await standaloneState([r.payment_collection_id], [`%${r.id}%`])),
    invitation: (await Promise.all((await q(`select data->>'invitationUrl' u from notification where idempotency_key = $1`, [`course-confirm:paid:${r.id}`])).map((x) => x.u).filter(Boolean)
      .map((u) => pdfOf(decodeURIComponent(u.replace(/^.*[?&]klic=/, "")).replace(r.id, r.id))))),
  })
})
scenario("poukaz z administrace zaplacený odkazem ComGate (elektronický → e-mail s PDF)", async (c) => {
  const body = { kind: "electronic", value: 1500, valid_until: new Date(Date.now() + 200 * 864e5).toISOString().slice(0, 10), buyer_name: "Kupující Poukazu", buyer_email: c.email,
    recipient_name: "Eva", recipient_email: `ckout-${RUN}-${c.side}-eva@localhost.test`, dedication: "Hodně radosti", payment: "comgate", paid: false, send: false }
  const r = await call(c.base, "POST", "/admin/gift-vouchers", { body, token: admin, pk: false })
  c.steps.push({ step: "poukaz s odkazem ComGate", res: r })
  const v = r.body?.gift_voucher
  created.vouchers.push(v?.id)
  dynCodes.add(v?.code)
  const row = (await q(`select payment_session_id, payment_collection_id from gift_voucher where id = $1`, [v?.id]))[0]
  await payByHook(c, row?.payment_session_id)
  c.extraState = async () => ({
    voucher: await q(`select v.kind, v.initial_value, v.balance, v.payment_method, v.payment_status, v.paid_at is not null as paid, v.status, v.sent_to, v.sent_at is not null as sent, v.recipient_email,
                              p.code = v.code as promo_code_ok, p.status as promo_status, p.is_tax_inclusive, am.type as m_type, am.value as promo_value, cp.name as campaign, cp.campaign_identifier
                         from gift_voucher v left join promotion p on p.id = v.promotion_id left join promotion_application_method am on am.promotion_id = p.id left join promotion_campaign cp on cp.id = p.campaign_id where v.id = $1`, [v?.id]),
    ...(await standaloneState([row?.payment_collection_id], [`%${v?.id}%`])),
    voucher_pdfs: await Promise.all((await q(`select data->>'pdfUrl' a, data->>'printPdfUrl' b from notification where idempotency_key = $1`, [`gift-voucher:paid:${v?.id}`]))
      .flatMap((x) => [x.a, x.b]).filter(Boolean).map((u) => pdfOf(decodeURIComponent(u.replace(/^.*[?&]klic=/, "")), [...dynCodes]))),
  })
})
scenario("zakázka: doplatek přes odkaz ComGate → „Doplatek přijat“ + doplatková faktura", async (c) => {
  await c.create(); await c.add(fx.mto.variant, 1, { made_to_order: { pieces: [] } }); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("cp-address")
  await c.req("made-to-order-payment", "POST", `/store/carts/${c.cart}/made-to-order-payment`)
  c.pc = (await q(`select payment_collection_id from cart_payment_collection where cart_id = $1`, [c.cart]))[0]?.payment_collection_id
  await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.complete()
  // zakázka hotová, čeká na peníze → odkaz na doplatek (podepsaný), zaplatit
  for (let i = 0; i < 30 && !(await q(`select 1 from production_order where order_id = $1`, [c.order])).length; i++) await sleep(300)
  await sleep(2500)
  await q(`update production_order set stage = 'awaiting_balance' where order_id = $1`, [c.order])
  // Přesměrování na bránu NEnásledovat (ven se nesmí nic poslat).
  const link = await fetch(`${c.base}/store/made-to-order/${c.order}/pay-balance?token=${signed("balance", c.order)}`, { redirect: "manual" })
  c.steps.push({ step: "odkaz na doplatek", res: { status: link.status, body: (link.headers.get("location") ?? "").replace(/MOCK-\d{4}-[0-9A-Z]{4}/g, "<trans>") } })
  const req = (await q(`select r.payment_session_id from production_payment_request r join production_order o on o.id = r.production_order_id where o.order_id = $1 and r.type = 'balance' order by r.created_at desc limit 1`, [c.order]))[0]
  await payByHook(c, req?.payment_session_id)
})

// Zachycení z administrace: objednávka „stará“ 10 min, aby odešel e-mail „Platba přijata“ (> 5 min).
const backdate = (orderId) => q(`update "order" set created_at = created_at - interval '10 minutes' where id = $1`, [orderId])
const admReq = (c, step, method, p, body) => c.req(step, method, p, { body, token: admin, pk: false })
// (Poukaz na dobírku obchod nepustí — platí se předem.)
scenario("dobírka: peníze přijaté v administraci po 10 min → „Platba přijata“, faktura", async (c) => {
  const t = c.customer.token
  await c.create(CZ, { locale: "cs", country_code: "cz" }, t); await c.add(fx.plain.variant, 1); await c.add(fx.second.variant, 2)
  await c.details(ADDR, t); await c.ship("cp-address")
  await c.req("payment-choice dobírka", "POST", `/store/carts/${c.cart}/payment-choice`, { body: { provider_id: "pp_dobirka_ceska-posta" }, token: t })
  await c.collection(t); await c.session("pp_dobirka_ceska-posta", undefined, t); await c.complete("complete", t)
  await sleep(2500); await backdate(c.order)
  await admReq(c, "dobírka zaplacena", "POST", `/admin/merchant-orders/${c.order}/dobirka-paid`)
  await sleep(1500)
  await admReq(c, "dobírka zaplacena znovu", "POST", `/admin/merchant-orders/${c.order}/dobirka-paid`)
  await admReq(c, "pickup-paid u dobírky (odmítnuto)", "POST", `/admin/merchant-orders/${c.order}/pickup-paid`)
})
scenario("osobní odběr: „Objednávka zaplacena“ + zachycení platby z administrace", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 2); await c.details(); await c.ship("personal-pickup")
  await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.complete()
  await sleep(2500); await backdate(c.order)
  await admReq(c, "dobirka-paid u odběru (odmítnuto)", "POST", `/admin/merchant-orders/${c.order}/dobirka-paid`)
  await admReq(c, "objednávka zaplacena", "POST", `/admin/merchant-orders/${c.order}/pickup-paid`)
  await sleep(1500)
  await admReq(c, "objednávka zaplacena znovu", "POST", `/admin/merchant-orders/${c.order}/pickup-paid`)
  const pay = (await q(`select p.id from order_payment_collection l join payment p on p.payment_collection_id = l.payment_collection_id where l.order_id = $1`, [c.order]))[0]?.id
  await admReq(c, "capture zachycené platby", "POST", `/admin/payments/${pay}/capture`, {})
  await admReq(c, "capture neexistující platby", "POST", `/admin/payments/pay_NEEXISTUJE0000000000000000/capture`, {})
  await admReq(c, "capture s cizím polem", "POST", `/admin/payments/${pay}/capture`, { amount: 10, poznamka: "x" })
})
scenario("zachycení z administrace: částečně, zbytek, nad rámec", async (c) => {
  await c.create(); await c.add(fx.second.variant, 3); await c.details(); await c.ship("personal-pickup")
  await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.complete()
  await sleep(2500); await backdate(c.order)
  const pay = (await q(`select p.id from order_payment_collection l join payment p on p.payment_collection_id = l.payment_collection_id where l.order_id = $1`, [c.order]))[0]?.id
  await admReq(c, "capture 0 (odmítnuto)", "POST", `/admin/payments/${pay}/capture`, { amount: 0 })
  await admReq(c, "capture 400", "POST", `/admin/payments/${pay}/capture?fields=id,amount,captured_at,*captures`, { amount: 400 })
  await admReq(c, "capture nad rámec (odmítnuto)", "POST", `/admin/payments/${pay}/capture`, { amount: 5000 })
  await sleep(1500)
  await admReq(c, "capture zbytku", "POST", `/admin/payments/${pay}/capture`, {})
})

scenario("vrácení peněz z administrace: ComGate část, nad rámec, zbytek; odběr celý s důvodem", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("cp-address")
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.complete()
  await sleep(3000); await backdate(c.order)
  const pay = (await q(`select p.id from order_payment_collection l join payment p on p.payment_collection_id = l.payment_collection_id where l.order_id = $1`, [c.order]))[0]?.id
  await admReq(c, "refund 100 s poznámkou", "POST", `/admin/payments/${pay}/refund?fields=id,amount,*refunds`, { amount: 100, note: "sleva za vadu" })
  await sleep(1500)
  await admReq(c, "refund nad rámec (odmítnuto)", "POST", `/admin/payments/${pay}/refund`, { amount: 100000 })
  await admReq(c, "refund nulový (validace)", "POST", `/admin/payments/${pay}/refund`, { amount: 0 })
  const left = (await q(`select (select sum(amount) from capture where payment_id = $1) - (select sum(amount) from refund where payment_id = $1) n`, [pay]))[0]?.n
  await admReq(c, "refund zbytku", "POST", `/admin/payments/${pay}/refund`, { amount: Number(left) })
  await sleep(1500)
  c.firstOrder = c.order
  // druhá objednávka: osobní odběr zaplacený v adminu, celé vrácení s důvodem
  await c.create(); await c.add(fx.second.variant, 1); await c.details(); await c.ship("personal-pickup")
  await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.complete("complete odběr")
  await sleep(2500)
  await admReq(c, "odběr zaplacen", "POST", `/admin/merchant-orders/${c.order}/pickup-paid`)
  await sleep(1500)
  const pay2 = (await q(`select p.id from order_payment_collection l join payment p on p.payment_collection_id = l.payment_collection_id where l.order_id = $1`, [c.order]))[0]?.id
  const reason = (await q(`select id from refund_reason where deleted_at is null order by created_at limit 1`))[0]?.id
  await admReq(c, "refund celý s důvodem", "POST", `/admin/payments/${pay2}/refund`, reason ? { refund_reason_id: reason } : {})
  c.extraState = async () => ({
    refunds: await q(`select r.amount, r.raw_amount, r.note, r.created_by is not null as by, r.refund_reason_id is not null as reason, p.provider_id, p.data - 'lastRefundRequestedAt' - 'refunded_at' as data
                        from refund r join payment p on p.id = r.payment_id join order_payment_collection l on l.payment_collection_id = p.payment_collection_id where l.order_id = any($1) order by p.provider_id, r.amount`, [[c.order, c.firstOrder]]),
    credit_lines: await q(`select version, amount, raw_amount, reference, reference_id is not null as has_ref, metadata from order_credit_line where order_id = any($1) order by version, amount`, [[c.order, c.firstOrder]]),
    changes: await q(`select ch.change_type, ch.status, ch.version, ch.created_by, ch.confirmed_by, a.action, a.amount, a.reference, a.applied from order_change ch join order_change_action a on a.order_change_id = ch.id where ch.order_id = any($1) order by ch.version`, [[c.order, c.firstOrder]]),
    first_order: await q(`select o.version, s.totals, (select json_agg(json_build_object('v', t.version, 'a', t.amount, 'r', t.reference) order by t.version, t.amount) from order_transaction t where t.order_id = o.id) trx,
                               (select count(*)::int from order_item i where i.order_id = o.id) items, pc.status pc_status, pc.refunded_amount from "order" o join order_summary s on s.order_id = o.id and s.version = o.version
                               join order_payment_collection l on l.order_id = o.id join payment_collection pc on pc.id = l.payment_collection_id where o.id = $1`, [c.firstOrder]),
    first_notifications: await q(`select template, idempotency_key, data from notification where resource_id = $1 and template = 'payment-refunded'`, [c.firstOrder]),
  })
}, { firstOrder: true })

scenario("vrácení rozdílu po úpravě objednávky (refund-difference): karta, ručně, bez rozdílu", async (c) => {
  await c.create(); await c.add(fx.plain.variant, 1); await c.details(); await c.ship("cp-address")
  await c.collection(); await c.session("pp_comgate_comgate", c.comgateData())
  await mock(`/__mock/comgate/${c.trans()}`, { status: "PAID" })
  await c.complete()
  await sleep(3000)
  await admReq(c, "bez rozdílu (404)", "POST", `/admin/merchant-orders/${c.order}/refund-difference`)
  await q(`update "order" set metadata = coalesce(metadata, '{}'::jsonb) || '{"refund_due": {"amount": 120, "currency_code": "czk", "reason": "customer_edit"}}'::jsonb where id = $1`, [c.order])
  await admReq(c, "rozdíl kartou", "POST", `/admin/merchant-orders/${c.order}/refund-difference`)
  await sleep(1500)
  c.firstOrder = c.order
  await c.create(); await c.add(fx.second.variant, 1); await c.details(); await c.ship("personal-pickup")
  await c.collection(); await c.session("pp_osobni-odber_pickup"); await c.complete("complete odběr")
  await sleep(2500)
  await q(`update "order" set metadata = coalesce(metadata, '{}'::jsonb) || '{"refund_due": {"amount": 80.5, "reason": "mto_cancelled"}}'::jsonb where id = $1`, [c.order])
  await admReq(c, "rozdíl ručně (bez karty)", "POST", `/admin/merchant-orders/${c.order}/refund-difference`)
  await admReq(c, "neexistující objednávka", "POST", `/admin/merchant-orders/order_NEEXISTUJE0000000000000000/refund-difference`)
  c.extraState = async () => ({
    first_order: await q(`select metadata->'refund_due' due, jsonb_array_length(metadata->'refund_history') n, (metadata->'refund_history'->0) - 'refunded_at' h from "order" where id = $1`, [c.firstOrder]),
    first_refunds: await q(`select r.amount, r.note, r.created_by is not null as by from refund r join payment p on p.id = r.payment_id join order_payment_collection l on l.payment_collection_id = p.payment_collection_id where l.order_id = $1`, [c.firstOrder]),
    first_notifications: await q(`select template, "to", idempotency_key, data, resource_id is not null as has_res from notification where idempotency_key like $1 or (resource_id = $2 and template = 'payment-refunded') order by template`, [`refund-difference:${c.firstOrder}:%`, c.firstOrder]),
    second_notifications: await q(`select template, idempotency_key, data from notification where idempotency_key like $1`, [`refund-difference:${c.order}:%`]),
  })
})

// Nastavení obchodu (store.metadata.merchant_settings) pro jeden scénář — oba backendy čtou totéž.
async function setSettings(patch) {
  await q(`update store set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{merchant_settings}', coalesce(metadata->'merchant_settings', '{}'::jsonb) || $1::jsonb) where deleted_at is null`, [JSON.stringify(patch)])
}

// ── stav v DB po scénáři ──────────────────────────────────────────────────────────
const stateOf = async (c, mockFrom) => {
  // vedlejší účinky běží po odpovědi — počkat, až se ustálí
  let prev = ""
  for (let i = 0; i < 20; i++) {
    await sleep(400)
    const calls = (await mock("/__mock/calls")).filter((x) => x.at >= mockFrom)
    const n = c.order ? (await q(`select count(*)::int n from notification where resource_id = $1`, [c.order]))[0].n : 0
    const sig = `${calls.length}/${n}`
    if (sig === prev && i >= 7) break // ≥ 3 s: obnova obchodu po rezervacích jde za 2 s
    prev = sig
  }
  // Zakázka: potvrzení objednávky čeká v obou backendech až 3 s na záznam souhlasů
  // (`commission-confirmation`) — počkat na e-mail order-placed a pak ještě na ustálení.
  const orderId = c.order ?? (await q(`select order_id from order_cart where cart_id = $1`, [c.cart]))[0]?.order_id
  if (orderId && (await q(`select 1 from production_order where order_id = $1`, [orderId])).length) {
    for (let i = 0; i < 30; i++) {
      if ((await q(`select 1 from notification where resource_id = $1 and template = 'order-placed'`, [orderId])).length) break
      await sleep(500)
    }
    await sleep(1500)
  }
  const out = {}
  const cart = (await q(`select completed_at is not null as completed, email, currency_code, metadata from cart where id = $1`, [c.cart]))[0]
  out.cart = cart
  out.items = await q(`select title, quantity, unit_price, is_custom_price, requires_shipping, is_discountable, metadata, variant_id is not null as has_variant from cart_line_item where cart_id = $1 and deleted_at is null`, [c.cart])
  const pcs = await q(`select pc.* from cart_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id where l.cart_id = $1`, [c.cart])
  out.payment_collections = pcs
  const pcIds = pcs.map((p) => p.id)
  out.sessions = await q(`select provider_id, amount, raw_amount, currency_code, data, context, status, authorized_at is not null as authorized, metadata, deleted_at is not null as deleted from payment_session where payment_collection_id = any($1)`, [pcIds])
  out.payments = await q(`select provider_id, amount, raw_amount, currency_code, data, captured_at is not null as captured, canceled_at is not null as canceled, metadata from payment where payment_collection_id = any($1)`, [pcIds])
  out.captures = await q(`select c.amount, c.raw_amount, c.created_by, c.metadata from capture c join payment p on p.id = c.payment_id where p.payment_collection_id = any($1) and c.deleted_at is null`, [pcIds])
  const orders = (await q(`select order_id from order_cart where cart_id = $1 and deleted_at is null`, [c.cart])).map((r) => r.order_id)
  out.order_count = orders.length
  if (orders.length) {
    const oid = orders[0]
    const o = (await q(`select region_id, customer_id is not null as has_customer, version, sales_channel_id, status, is_draft_order, email, currency_code, no_notification, metadata, locale, canceled_at from "order" where id = $1`, [oid]))[0]
    out.order = o
    out.order_addresses = await q(`select a.company, a.first_name, a.last_name, a.address_1, a.city, a.country_code, a.postal_code, a.phone, a.metadata, (o.shipping_address_id = a.id) as shipping from order_address a join "order" o on o.id = $1 and a.id in (o.shipping_address_id, o.billing_address_id)`, [oid])
    out.order_items = await q(`select oi.version, oi.quantity, oi.raw_quantity, oi.fulfilled_quantity, oi.metadata as item_meta, oi.unit_price as oi_unit_price, li.title, li.subtitle, li.thumbnail, li.product_title, li.product_description, li.product_subtitle, li.product_type, li.product_collection, li.product_handle, li.variant_sku, li.variant_title, li.variant_option_values, li.requires_shipping, li.is_discountable, li.is_tax_inclusive, li.unit_price, li.raw_unit_price, li.compare_at_unit_price, li.metadata, li.is_custom_price, li.is_giftcard, li.variant_id is not null as has_variant, li.product_id is not null as has_product
                                from order_item oi join order_line_item li on li.id = oi.item_id where oi.order_id = $1 and oi.deleted_at is null`, [oid])
    out.order_adjustments = await q(`select a.code, a.amount, a.raw_amount, a.description, a.provider_id, a.is_tax_inclusive, a.version from order_line_item_adjustment a join order_item oi on oi.item_id = a.item_id where oi.order_id = $1`, [oid])
    out.order_shipping = await q(`select s.version, m.name, m.description, m.amount, m.raw_amount, m.is_tax_inclusive, m.data, m.metadata, m.is_custom_amount from order_shipping s join order_shipping_method m on m.id = s.shipping_method_id where s.order_id = $1`, [oid])
    out.order_summary = await q(`select version, totals from order_summary where order_id = $1`, [oid])
    out.order_transactions = await q(`select version, amount, raw_amount, currency_code, reference from order_transaction where order_id = $1`, [oid])
    out.order_links = {
      promotions: (await q(`select count(*)::int n from order_promotion where order_id = $1`, [oid]))[0].n,
      payment_collections: (await q(`select count(*)::int n from order_payment_collection where order_id = $1`, [oid]))[0].n,
      changes: await q(`select change_type, status, version from order_change where order_id = $1`, [oid]),
    }
    out.reservations = await q(`select r.quantity, r.raw_quantity, r.allow_backorder, r.location_id, r.description, r.metadata, r.deleted_at is not null as deleted from reservation_item r join order_item oi on oi.item_id = r.line_item_id where oi.order_id = $1`, [oid])
    out.notifications = await q(`select "to", channel, template, trigger_type, resource_type, status, idempotency_key, provider_id, data from notification where resource_id = $1 or idempotency_key like '%' || $1 || '%'
                                   or idempotency_key in (select 'gift-voucher:paid:' || id from gift_voucher where order_id = $1) or idempotency_key in (select 'mn:gift-voucher-paid:' || id from gift_voucher where order_id = $1)
                                order by template, channel, trigger_type`, [oid])
    out.activity = await q(`select kind, action, status, actor, summary, ref_type from activity_event where ref_id = $1 order by action`, [oid])
    out.merchant_state = await q(`select stage, requires_attention, attention_reason, stage_history from merchant_order_state where order_id = $1`, [oid])
    out.production = await q(`select stage, line_title, line_quantity, raw_line_quantity, line_total, raw_line_total, order_extras_paid, deposit_amount, raw_deposit_amount, deposit_percentage,
                                     agreed_total, original_total, raw_original_total, currency_code, customer_note, confirmation_pdf_key, confirmation_terms_version,
                                     confirmation_sent_at is not null as confirmation_sent, line_item_id is not null as has_line
                                from production_order where order_id = $1`, [oid])
    out.production_notes = await q(`select text, image_url, visible_to_customer, created_by, production_order_id is not null as has_po from production_note where order_id = $1`, [oid])
    out.production_requests = await q(`select r.type, r.status, r.amount, r.raw_amount, r.currency_code, r.payment_collection_id is not null as has_pc, r.payment_session_id is not null as has_session,
                                              r.provider_transaction_id is not null as has_trans, r.payment_url, r.selected_method, r.provider_status, r.create_state, r.idempotency_key, r.paid_at is not null as paid
                                         from production_payment_request r join production_order o on o.id = r.production_order_id where o.order_id = $1`, [oid])
    out.order_collections = await q(`select pc.amount, pc.raw_amount, pc.currency_code, pc.status, pc.metadata from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id where l.order_id = $1 and l.deleted_at is null`, [oid])
    const bought = await q(`select v.code, v.kind, v.initial_value, v.balance, v.currency_code, v.recipient_name, v.recipient_email, v.dedication, v.buyer_name, v.buyer_email, v.note,
                                   v.payment_method, v.payment_status, v.paid_at is not null as paid, v.status, v.sent_to, v.sent_at is not null as sent, v.order_line_item_id,
                                   p.code = v.code as promo_code_ok, p.status as promo_status, p.is_tax_inclusive, p.is_automatic, am.type as m_type, am.target_type, am.allocation, am.value as promo_value, am.raw_value, am.currency_code as m_currency,
                                   cp.name as campaign, cp.campaign_identifier, cp.ends_at = v.valid_until as ends_ok, (select count(*)::int from promotion_campaign_budget b where b.campaign_id = cp.id) as budgets
                              from gift_voucher v left join promotion p on p.id = v.promotion_id left join promotion_application_method am on am.promotion_id = p.id left join promotion_campaign cp on cp.id = p.campaign_id
                             where v.order_id = $1 and v.order_line_item_id is not null order by v.order_line_item_id`, [oid])
    for (const b of bought) dynCodes.add(b.code)
    out.bought_vouchers = bought.map(({ order_line_item_id, ...b }) => ({ ...b, line: order_line_item_id.replace(/^.*#/, "#") }))
    out.vouchers = await q(`select r.amount, r.note, v.balance, v.status, p.status as promo_status, am.value as promo_value from gift_voucher_redemption r join gift_voucher v on v.id = r.voucher_id left join promotion p on p.id = v.promotion_id left join promotion_application_method am on am.promotion_id = p.id where r.order_id = $1`, [oid])
    // PDF dokladů (Potvrzení objednávky v metadatech, Potvrzení zakázky u zakázky) textem.
    const keys = [o.metadata?.confirmation_pdf_key, ...(await q(`select confirmation_pdf_key k from production_order where order_id = $1 order by created_at, id`, [oid])).map((r) => r.k)].filter(Boolean)
    out.pdfs = await Promise.all(keys.map((k) => pdfOf(k)))
    // PDF poukazů z e-mailu (adresa v datech notifikace) — text bez kódu.
    const vkeys = (await q(`select data->>'pdfUrl' a, data->>'printPdfUrl' b from notification where template = 'gift-voucher' and data->>'voucherUrl' like any (select '%' || id || '%' from gift_voucher where order_id = $1) order by idempotency_key`, [oid]))
      .flatMap((r) => [r.a, r.b]).filter(Boolean).map((u) => decodeURIComponent(u.replace(/^.*[?&]klic=/, "")))
    out.voucher_pdfs = await Promise.all(vkeys.map((k) => pdfOf(k, [...dynCodes])))
    // Věrnostní kód (kampaň zákazníka po N. nákupu).
    if (c.customer?.id) {
      out.loyalty = await q(`select cp.name, cp.campaign_identifier, cp.ends_at - cp.starts_at as span, p.status, p.is_automatic, p.is_tax_inclusive, am.type, am.target_type, am.allocation, am.value, am.raw_value, am.currency_code,
                                    b.type as budget, b.limit, b.raw_limit, b.used, b.raw_used, r.attribute, r.operator, (select array_agg(rv.value order by rv.value) from promotion_rule_value rv where rv.promotion_rule_id = r.id) as rule_values
                               from promotion_campaign cp join promotion p on p.campaign_id = cp.id left join promotion_application_method am on am.promotion_id = p.id
                               left join promotion_campaign_budget b on b.campaign_id = cp.id left join promotion_promotion_rule pr on pr.promotion_id = p.id left join promotion_rule r on r.id = pr.promotion_rule_id
                              where cp.campaign_identifier like $1`, [`shop-kod-${c.customer.id}-%`])
    }
  }
  if (c.extraState) Object.assign(out, await c.extraState())
  out.mock = (await mock("/__mock/calls")).filter((x) => x.at >= mockFrom && !x.path.includes("telemetry"))
    // Obnova obchodu po zápisu z adminu: Rust volá službu obchodu v síti (STOREFRONT_INTERNAL_URL),
    // Medusa veřejnou adresu — tělo je stejné, cesta se sjednotí.
    .map((x) => { let b = x.body; try { b = JSON.parse(x.body) } catch {} ; return { route: `${x.method} ${x.path}`.replace(/^POST \/ext\/obchod\.test\/api\/revalidate$/, "POST /api/revalidate"), body: b } })
  out.skipped = { mock: out.mock.filter(SKIPPED).length, notifications: (out.notifications ?? []).filter(SKIPPED).length }
  out.mock = out.mock.filter((x) => !SKIPPED(x) && !CACHED(x))
  if (out.notifications) out.notifications = out.notifications.filter((x) => !SKIPPED(x))
  if (out.activity) out.activity = out.activity.filter((x) => !SKIPPED(x))
  // Snímek objednávky v e-mailu (`data.order`) vzniká souběžně s fakturou iDoklad — razítka
  // `idoklad_*` v něm jsou podle časování (v Meduse i v Rustu). Na objednávce samé se
  // porovnávají (`order`); ze snímku se vynechají.
  const unstamp = (data) => {
    const m = data?.order?.metadata
    if (m && typeof m === "object") for (const k of Object.keys(m)) if (k.startsWith("idoklad_") || k.startsWith("confirmation_pdf_")) delete m[k]
  }
  for (const n of out.notifications ?? []) unstamp(n.data)
  for (const x of out.mock) unstamp(x.body?.data)
  return out
}

let total = 0, same = 0, expected = 0
const fails = []
for (const sc of scenarios.filter((s) => !ONLY || s.name.includes(ONLY))) {
  fx.voucherA = await voucher(); fx.voucherB = await voucher()
  await sleep(3000) // obnova obchodu po založení poukazů (promotion.created) ať nepadne do okna scénáře
  const res = {}
  if (sc.before) await sc.before()
  for (const side of ["a", "b"]) {
    const c = ctx(side === "a" ? A : B, side)
    const from = Date.now()
    try { await sc.fn(c) } catch (e) { c.steps.push({ step: "výjimka", res: { status: 0, body: String(e) } }); console.log(`  ! ${side}: ${e?.stack ?? e}`) }
    res[side] = { steps: c.steps, state: await stateOf(c, from), order: c.order }
  }
  if (sc.after) await sc.after()
  console.log(`
▶ ${sc.name}${sc.expectedDiff ? "  [záměrná odchylka]" : ""}`)
  const before = { total, same, fails: fails.length }
  const na = normalizer(), nb = normalizer()
  const n = Math.max(res.a.steps.length, res.b.steps.length)
  for (let i = 0; i < n; i++) {
    const a = res.a.steps[i], b = res.b.steps[i]
    total++
    const ja = a && na({ s: a.res.status, b: a.res.body }), jb = b && nb({ s: b.res.status, b: b.res.body })
    const d = diff(ja, jb)
    const engineOk = !b || b.res.engine === "rust" || !["POST", "GET"].includes(b.step) // jen informativně
    if (!d.length && engineOk) same++
    else fails.push(`${sc.name} › ${a?.step ?? b?.step}`)
    console.log(`  ${d.length ? "✗" : "✓"} ${(a?.step ?? b?.step).padEnd(60)} A ${a?.res.status} | B ${b?.res.status} ${b?.res.engine}`)
    for (const line of d.slice(0, VERBOSE ? 40 : 6)) console.log(`      ${line}`)
  }
  // stav DB
  console.log(`  · vynecháno (jen Medusa): A ${JSON.stringify(res.a.state.skipped)} / B ${JSON.stringify(res.b.state.skipped)}`)
  delete res.a.state.skipped; delete res.b.state.skipped
  for (const key of new Set([...Object.keys(res.a.state), ...Object.keys(res.b.state)])) {
    total++
    let d = withoutRace(diff(na(res.a.state[key], key), nb(res.b.state[key], key)))
    // PDF potvrzení, jehož adresu Medusa ztratila (viz RACE): v A chybí, v B je.
    const lostKey = !res.a.state.order?.metadata?.confirmation_pdf_key && res.b.state.order?.metadata?.confirmation_pdf_key && res.a.state.order?.metadata?.idoklad_invoice_id
    if (key === "pdfs" && lostKey) {
      const kept = d.filter((l) => !/^\.\d+: A=undefined /.test(l))
      raceDiffs += d.length - kept.length
      d = kept
    }
    if (!d.length) same++
    else fails.push(`${sc.name} › DB ${key}`)
    console.log(`  ${d.length ? "✗" : "✓"} DB ${key}`)
    for (const line of d.slice(0, VERBOSE ? 40 : 6)) console.log(`      ${line}`)
    // Text PDF: místo useknutého řetězce slova, která se liší (počty v A / B).
    if (d.length && /pdfs$/.test(key)) {
      const words = (x) => (typeof x === "string" ? x.split(" ") : []).reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1), new Map())
      for (const [i, a] of (res.a.state[key] ?? []).entries()) {
        const wa = words(a), wb = words((res.b.state[key] ?? [])[i])
        const delta = [...new Set([...wa.keys(), ...wb.keys()])].filter((w) => wa.get(w) !== wb.get(w)).map((w) => `${w} ${wa.get(w) ?? 0}/${wb.get(w) ?? 0}`)
        if (delta.length) console.log(`      PDF ${i} slova A/B: ${delta.slice(0, 30).join(" | ")}`)
      }
    }
  }
  // Objednávku z Rustu čte admin Medusy i Rust stejně jako objednávku z Medusy.
  if (res.a.order && res.b.order) {
    for (const [label, base, p] of [["admin Medusy", A, "/admin/orders/"], ["admin Rustu", B, "/admin/orders/"], ["obchod Rustu", B, "/store/orders/"]]) {
      total++
      const ra = await (await fetch(`${base}${p}${res.a.order}`, { headers: { authorization: `Bearer ${admin}`, "x-publishable-api-key": PK } })).json()
      const rb = await (await fetch(`${base}${p}${res.b.order}`, { headers: { authorization: `Bearer ${admin}`, "x-publishable-api-key": PK } })).json()
      const d = withoutRace(diff(normalizer()(ra), normalizer()(rb)))
      if (!d.length) same++
      else fails.push(`${sc.name} › čtení ${label}`)
      console.log(`  ${d.length ? "✗" : "✓"} objednávka čtená přes ${label}`)
      for (const line of d.slice(0, VERBOSE ? 40 : 6)) console.log(`      ${line}`)
    }
  }
  if (sc.expectedDiff) {
    expected += total - before.total
    total = before.total
    same = before.same
    fails.length = before.fails
  }
}

// (konec smyčky výše) — scénáře se záměrnou odchylkou se nepočítají jako shoda ani chyba
// ── úklid ─────────────────────────────────────────────────────────────────────────
for (const id of created.promotions) await adm("DELETE", `/admin/promotions/${id}`).catch(() => {})
for (const id of created.products) await adm("DELETE", `/admin/products/${id}`).catch(() => {})
for (const id of created.customers) await adm("DELETE", `/admin/customers/${id}`).catch(() => {})
await q(`delete from product_production_profile where id = $1`, [`pprof_ckout_${RUN}`])
await q(`update course_term set deleted_at = now() where id = $1`, [fx.courseTerm])
await db.end()
if (badTokens.length) fails.push(`podpisy odkazů nesedí s id objednávky: ${[...new Set(badTokens)].slice(0, 5).join(", ")}`)
console.log(`\n${same}/${total} shodně (+ ${expected} kroků záměrné odchylky, ${raceDiffs} řádků ztraceného zápisu metadat v Meduse)${fails.length ? `\nRozdíly:\n  ${fails.join("\n  ")}` : ""}`)
process.exit(fails.length ? 1 : 0)
