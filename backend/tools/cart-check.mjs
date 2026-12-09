// Košík: Medusa (A) a Rust (B) vedle sebe nad stejnou databází.
//
//   node backend-rs/tools/cart-check.mjs                 # A=:9000, B=:9303
//   node backend-rs/tools/cart-check.mjs --only=promo    # jen scénáře s „promo" v názvu
//   node backend-rs/tools/cart-check.mjs --keep          # testovací data nemazat
//
// Každý scénář běží dvakrát — jednou celý proti Meduse, jednou celý proti Rustu, vždy
// s čerstvými košíky — a porovná se každá odpověď po normalizaci (id podle pořadí
// výskytu, časy, razítka kusů zakázky). Křížové scénáře: košík z Medusy upravený
// Rustem a naopak (proti stejné cestě jen přes Medusu). Nakonec důkaz, že košík
// založený a naplněný Rustem dokončí Medusa (platba „Osobní odběr", objednávka).
//
// Testovací data mají předponu RSCART (výrobky, akce, e-maily) a na konci se smažou
// přes admin API Medusy; košíky (admin API je mazat neumí) se měkce smažou v DB.

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || "").split("=").slice(1).join("=") || d
const A = arg("a", "http://localhost:9000")
const B = arg("b", "http://localhost:9303")
const ONLY = arg("only", "")
const KEEP = process.argv.includes("--keep")
const VERBOSE = process.argv.includes("--verbose")

const readEnv = (f) =>
  fs.existsSync(f)
    ? Object.fromEntries(
        fs.readFileSync(f, "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"(.*)"$/, "$1")]),
      )
    : {}
const env = { ...readEnv(path.join(repo, "backend/.env")), ...readEnv(path.join(repo, "backend-rs/.env")) }

// pg z node_modules backendu (worktree je nemá — vezme se hlavní strom vedle).
const pgRoots = [path.join(repo, "backend/node_modules/.pnpm"), path.resolve(repo, "../../ValeEcom-v2/backend/node_modules/.pnpm")]
const pgRoot = pgRoots.find((r) => fs.existsSync(r))
const pgDir = fs.readdirSync(pgRoot).filter((d) => /^pg@\d/.test(d)).sort().pop()
const { Client } = createRequire(path.join(pgRoot, pgDir, "node_modules/pg/package.json"))("pg")
// DB musí být ta, nad kterou běží Medusa A. Ve worktree má `backend-rs/.env` vlastní kopii
// (`eshop_<díl>_test`), takže proti hlavní Meduse :9000 je potřeba `--db=…/eshop`, nebo
// pustit srovnání proti vlastní Meduse worktree (`--a=http://localhost:93xx`).
const db = new Client({ connectionString: arg("db", env.DATABASE_URL) })
await db.connect()
const q = async (sql, params = []) => (await db.query(sql, params)).rows

// ── HTTP ──────────────────────────────────────────────────────────────────────────────
const admin = (await (await fetch(`${A}/auth/user/emailpass`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: env.MEDUSA_ADMIN_EMAIL || "admin@localhost.test", password: env.MEDUSA_ADMIN_PASSWORD || "local-admin-123" }),
})).json()).token
const adm = async (method, p, body) => {
  const r = await fetch(A + p, { method, headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
  const t = await r.text()
  let j; try { j = JSON.parse(t) } catch { j = t }
  if (r.status >= 400) throw new Error(`admin ${method} ${p} → ${r.status} ${t.slice(0, 300)}`)
  return j
}
const keys = (await adm("GET", "/admin/api-keys?type=publishable")).api_keys
const PK = (keys.find((k) => k.title === "Webshop") ?? keys[0]).token

const call = async (base, method, p, { body, token, pk = true, raw } = {}) => {
  const h = {}
  if (body !== undefined) h["content-type"] = "application/json"
  if (pk) h["x-publishable-api-key"] = PK
  if (token) h.authorization = `Bearer ${token}`
  const r = await fetch(base + p, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) })
  const text = await r.text()
  let json
  try { json = JSON.parse(text) } catch { json = text }
  return { status: r.status, engine: r.headers.get("x-engine") ?? "medusa", body: json }
}

// ── normalizace ───────────────────────────────────────────────────────────────────────
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const ID = /\b(cart|cali|casm|caaddr|caliadj|casmadj|calitxl|casmtxl|cus|cartpromo|pay_col|payses|order|ordli)_[0-9A-Z]{26}\b/g
// Skupina balíčku (`bundle_group_id`) = randomUUID na každé straně.
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g
const normalizer = () => {
  const map = new Map()
  const id = (m) => {
    if (!map.has(m)) map.set(m, `<${UUID.test(m) ? "uuid" : m.split("_")[0]}#${map.size}>`)
    UUID.lastIndex = 0
    return map.get(m)
  }
  // Pořadí vnořených řádků (položky, dopravy, slevy…) Medusa neurčuje — rozhoduje fyzické
  // umístění řádků v tabulce po zápisech. Řadí se proto podle obsahu bez id a časů.
  const canon = (x) => {
    // Vnořená pole (slevy položky…) taky bez pořadí — jinak by syrové pořadí slev v jedné
    // položce rozhodlo o pořadí položek a čísla id by se rozešla.
    if (Array.isArray(x)) {
      const m = x.map(canon)
      return m.every((y) => y && typeof y === "object") ? m.sort((p, q) => JSON.stringify(p).localeCompare(JSON.stringify(q))) : m
    }
    if (x && typeof x === "object") return Object.fromEntries(Object.keys(x).sort().map((key) => [key, canon(x[key])]))
    if (typeof x === "string") return ISO.test(x) ? "" : x.replace(ID, "").replace(UUID, "")
    return x
  }
  const shape = (v) => JSON.stringify(canon(v))
  const norm = (v, k = "") => {
    if (Array.isArray(v)) {
      const sorted = v.every((x) => x && typeof x === "object") ? [...v].sort((a, b) => shape(a).localeCompare(shape(b))) : v
      return sorted.map((x) => norm(x))
    }
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((key) => [key, norm(v[key], key)]))
    if (typeof v === "string") {
      if (ISO.test(v)) return "<čas>"
      if (k === "piece_key") return v.replace(/^[0-9a-z]+-/, "<kus>-")
      return v.replace(ID, id).replace(UUID, id).replace(/rscart-\d+-(?:[xu]|bg)?[ab]@/g, "rscart-<run>@")
    }
    return v
  }
  return norm
}

let same = 0, total = 0
const fails = []
const compareSteps = (label, sa, sb, { engine = true } = {}) => {
  const na = normalizer(), nb = normalizer()
  const n = Math.max(sa.length, sb.length)
  for (let i = 0; i < n; i++) {
    const a = sa[i], b = sb[i]
    const tag = `${label} › ${a?.step ?? b?.step ?? i}`
    total++
    const ja = JSON.stringify(a && na(a.res.body)), jb = JSON.stringify(b && nb(b.res.body))
    const eq = a && b && a.res.status === b.res.status && ja === jb
    const engOk = !engine || !b?.expect || b.res.engine === b.expect
    if (eq && engOk) same++
    else fails.push(tag)
    console.log(`${eq && engOk ? "✓" : "✗"} ${tag.padEnd(78)} A ${a?.res.status} | B ${b?.res.status} ${b?.res.engine}`)
    if (!eq || VERBOSE) {
      // první rozdíl
      const pa = a && na(a.res.body), pb = b && nb(b.res.body)
      const diff = (x, y, p) => {
        if (JSON.stringify(x) === JSON.stringify(y)) return null
        if (x && y && typeof x === "object" && typeof y === "object" && Array.isArray(x) === Array.isArray(y)) {
          for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
            const d = diff(x[key], y[key], `${p}.${key}`)
            if (d) return d
          }
        }
        return `${p}: A=${JSON.stringify(x)?.slice(0, 300)}  B=${JSON.stringify(y)?.slice(0, 300)}`
      }
      if (!eq) console.log(`    ${diff(pa, pb, "")}`)
      if (!eq && process.argv.includes("--dump")) console.log(`    A: ${JSON.stringify(pa)}\n    B: ${JSON.stringify(pb)}`)
    }
  }
}

// ── testovací data ────────────────────────────────────────────────────────────────────
const RUN = Date.now()
const created = { products: [], promotions: [], customers: [], carts: new Set() }
const region = Object.fromEntries((await q(`select r.id, rc.iso_2 from region r join region_country rc on rc.region_id = r.id where r.deleted_at is null`)).map((r) => [r.iso_2, r.id]))
const CZ = region.cz, SK = region.sk
const so = Object.fromEntries((await q(`select so.id, t.code from shipping_option so join shipping_option_type t on t.id = so.shipping_option_type_id where so.deleted_at is null`)).map((r) => [r.code, r.id]))
const sc = (await q(`select sales_channel_id from publishable_api_key_sales_channel l join api_key k on k.id = l.publishable_key_id where k.token = $1`, [PK]))[0]?.sales_channel_id
const stockLocation = (await q(`select stock_location_id from sales_channel_stock_location where sales_channel_id = $1 and deleted_at is null limit 1`, [sc]))[0]?.stock_location_id
const profile = (await q(`select id from shipping_profile where deleted_at is null order by created_at limit 1`))[0]?.id

// Běžná varianta s cenou v CZK i EUR, bez ceníku; varianta v aktivním výprodeji (CZK).
const plainVariants = await q(`
  select v.id, v.product_id from product_variant v join product p on p.id = v.product_id and p.status = 'published' and p.deleted_at is null
  join product_variant_price_set ps on ps.variant_id = v.id
  where v.deleted_at is null and coalesce(p.metadata->>'made_to_order','') <> 'true' and coalesce(p.metadata->>'voucher_custom_amount','') <> 'true'
    and p.metadata ? 'glaze'
    and exists (select 1 from price x where x.price_set_id = ps.price_set_id and x.currency_code = 'czk' and x.price_list_id is null and x.deleted_at is null)
    and exists (select 1 from price x where x.price_set_id = ps.price_set_id and x.currency_code = 'eur' and x.price_list_id is null and x.deleted_at is null)
    and not exists (select 1 from price x where x.price_set_id = ps.price_set_id and x.price_list_id is not null and x.deleted_at is null)
  order by v.id limit 3`)
const saleVariant = (await q(`
  select v.id from product_variant v join product p on p.id = v.product_id and p.status = 'published' and p.deleted_at is null
  join product_variant_price_set ps on ps.variant_id = v.id
  join price x on x.price_set_id = ps.price_set_id and x.deleted_at is null and x.currency_code = 'czk'
  join price_list pl on pl.id = x.price_list_id and pl.status = 'active' and pl.type = 'sale' and (pl.starts_at is null or pl.starts_at <= now()) and (pl.ends_at is null or pl.ends_at >= now())
  where v.deleted_at is null and coalesce(p.metadata->>'made_to_order','') <> 'true'
  order by v.id limit 1`))[0]?.id
const mtoVariant = (await q(`select v.id from product_variant v join product p on p.id = v.product_id where p.metadata->>'made_to_order' = 'true' and p.status = 'published' and p.deleted_at is null and v.deleted_at is null order by v.id limit 1`))[0]?.id
const voucherCustom = (await q(`select v.id from product_variant v join product p on p.id = v.product_id where p.metadata->>'voucher_custom_amount' = 'true' and p.deleted_at is null and v.deleted_at is null limit 1`))[0]?.id
const voucherFixed = (await q(`select v.id from product_variant v join product p on p.id = v.product_id where p.title like '%Dárkový poukaz 1 000%' and p.deleted_at is null and v.deleted_at is null limit 1`))[0]?.id
const [V1, V2, V3] = plainVariants.map((v) => v.id)
const P1 = plainVariants[0]?.product_id
const P2 = plainVariants[1]?.product_id

console.log(`A=${A}  B=${B}  běh ${RUN}`)
console.log(`regiony cz=${CZ} sk=${SK}; varianty ${V1} ${V2} ${V3}; výprodej ${saleVariant}; zakázka ${mtoVariant}; poukazy ${voucherCustom} ${voucherFixed}\n`)

/** Testovací výrobek (publikovaný, v kanálu klíče, s profilem dopravy). */
const product = async (name, { metadata = {}, manage = false, backorder = true, stock = null, czk = 500, eur = 20, discountable = true, weight } = {}) => {
  const { product: p } = await adm("POST", "/admin/products", {
    title: `RSCART ${name} ${RUN}`,
    handle: `rscart-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${RUN}`,
    status: "published",
    discountable,
    metadata,
    ...(weight ? { weight } : {}),
    shipping_profile_id: profile,
    sales_channels: [{ id: sc }],
    options: [{ title: "Velikost", values: ["Jedna"] }],
    variants: [{
      title: "Jedna", options: { Velikost: "Jedna" }, manage_inventory: manage, allow_backorder: backorder,
      prices: [{ amount: czk, currency_code: "czk" }, { amount: eur, currency_code: "eur" }],
    }],
  })
  created.products.push(p.id)
  const v = p.variants[0]
  if (stock !== null) {
    const inv = (await q(`select inventory_item_id from product_variant_inventory_item where variant_id = $1 and deleted_at is null`, [v.id]))[0]?.inventory_item_id
    if (!inv) throw new Error(`varianta ${v.id} není v DB ${new URL(arg("db", env.DATABASE_URL)).pathname} — Medusa A (${A}) běží nad jinou databází (--db=…)`)
    const has = (await q(`select 1 from inventory_level where inventory_item_id = $1 and location_id = $2 and deleted_at is null`, [inv, stockLocation])).length
    if (has) await adm("POST", `/admin/inventory-items/${inv}/location-levels/${stockLocation}`, { stocked_quantity: stock })
    else await adm("POST", `/admin/inventory-items/${inv}/location-levels`, { location_id: stockLocation, stocked_quantity: stock })
  }
  return { product: p.id, variant: v.id }
}

const promotion = async (code, application_method, extra = {}) => {
  const { promotion: p } = await adm("POST", "/admin/promotions", { code, type: "standard", status: "active", is_automatic: false, application_method, ...extra })
  created.promotions.push(p.id)
  return p
}

const fx = {}
let failure = null
try {
fx.noPromo = await product("Bez slev", { metadata: { no_promo: true, packaging_price: 15 }, discountable: false, czk: 300 })
fx.priceOnRequest = await product("Cena po domluve", { metadata: { price_on_request: true, made_to_order: true }, czk: 1000 })
fx.clearance = await product("Vyprodej kus", { metadata: { clearance: true }, manage: true, backorder: false, stock: 1, czk: 250 })
fx.limited = await product("Malo skladem", { manage: true, backorder: false, stock: 2, czk: 120 })
fx.fragile = await product("Krehke velke", { metadata: { fragile: true, shipping_class: "velke", packaging_price: 35 }, czk: 990 })
fx.personal = await product("Na miru", { metadata: { is_personalized: true }, czk: 400 })
const C = {
  pct: `RSCART${RUN}PCT`,
  fixed: `RSCART${RUN}FIX`,
  ship: `RSCART${RUN}SHIP`,
  off: `RSCART${RUN}OFF`,
  eur: `RSCART${RUN}EUR`,
  incl: `RSCART${RUN}INCL`,
  auto: `RSCART${RUN}AUTO`,
}
await promotion(C.pct, { type: "percentage", target_type: "order", allocation: "across", value: 10 })
await promotion(C.fixed, {
  type: "fixed", target_type: "items", allocation: "each", value: 50, max_quantity: 2, currency_code: "czk",
  target_rules: [{ attribute: "items.product.id", operator: "in", values: [P1, fx.noPromo.product] }],
})
await promotion(C.ship, { type: "percentage", target_type: "shipping_methods", allocation: "each", value: 100, max_quantity: 1 })
await promotion(C.off, { type: "percentage", target_type: "order", allocation: "across", value: 50 }, { status: "inactive" })
await promotion(C.eur, { type: "fixed", target_type: "order", allocation: "across", value: 5, currency_code: "eur" })
await promotion(C.incl, { type: "fixed", target_type: "order", allocation: "across", value: 333, currency_code: "czk" }, { is_tax_inclusive: true })
// Kup a dostaneš (buyget): 2 ks P1 → 1 ks P1 zdarma (nejvýš 2×); 1 ks P1 → P2 za půl;
// pevně 100 Kč z P2 za každý P1 (sdílí kusy s první akcí); automatická jen pro e-mail běhu.
const pr = (ids) => [{ attribute: "items.product.id", operator: "in", values: ids }]
Object.assign(C, { bg: `RSCART${RUN}BG`, bgHalf: `RSCART${RUN}BGHALF`, bgFix: `RSCART${RUN}BGFIX`, bgAuto: `RSCART${RUN}BGAUTO` })
await promotion(C.bg, { type: "percentage", target_type: "items", allocation: "each", value: 100, max_quantity: 2, apply_to_quantity: 1, buy_rules_min_quantity: 2, buy_rules: pr([P1]), target_rules: pr([P1]) }, { type: "buyget" })
await promotion(C.bgHalf, { type: "percentage", target_type: "items", allocation: "each", value: 50, max_quantity: 1, apply_to_quantity: 1, buy_rules_min_quantity: 1, buy_rules: pr([P1]), target_rules: pr([P2]) }, { type: "buyget" })
await promotion(C.bgFix, { type: "fixed", target_type: "items", allocation: "each", value: 100, currency_code: "czk", max_quantity: 3, apply_to_quantity: 1, buy_rules_min_quantity: 1, buy_rules: pr([P1]), target_rules: pr([P2]) }, { type: "buyget" })
await promotion(C.bgAuto, { type: "percentage", target_type: "items", allocation: "each", value: 20, max_quantity: 5, apply_to_quantity: 2, buy_rules_min_quantity: 1, buy_rules: pr([P2]), target_rules: pr([P1, P2]) }, {
  type: "buyget", is_automatic: true,
  rules: [{ attribute: "email", operator: "in", values: [`rscart-${RUN}-bga@localhost.test`, `rscart-${RUN}-bgb@localhost.test`] }],
})
// Automatická akce jen pro e-mail tohoto běhu — cizích košíků se netýká.
await promotion(C.auto, { type: "percentage", target_type: "items", allocation: "each", value: 5, max_quantity: 99 }, {
  is_automatic: true,
  rules: [{ attribute: "email", operator: "in", values: [`rscart-${RUN}-a@localhost.test`, `rscart-${RUN}-b@localhost.test`] }],
})

// Zákazník s účtem (registrace přes Medusu) pro přihlášený košík.
const registerCustomer = async (tag) => {
  const email = `rscart-${RUN}-${tag}@localhost.test`
  const reg = (await call(A, "POST", "/auth/customer/emailpass/register", { body: { email, password: "secret123" }, pk: false })).body.token
  const c = await call(A, "POST", "/store/customers", { token: reg, body: { email, first_name: "Rs", last_name: "Cart" } })
  created.customers.push(c.body.customer.id)
  const login = (await call(A, "POST", "/auth/customer/emailpass", { body: { email, password: "secret123" }, pk: false })).body.token
  return { email, token: login, id: c.body.customer.id }
}
const custA = await registerCustomer("ua"), custB = await registerCustomer("ub")

// Dárkový poukaz (zaplacený, 1 500 Kč) — v Meduse je to akce s kódem poukazu.
const validUntil = new Date(Date.now() + 90 * 864e5).toISOString().slice(0, 10)
const voucher = (await adm("POST", "/admin/gift-vouchers", {
  kind: "physical", value: 1500, valid_until: validUntil, buyer_name: `RSCART ${RUN}`, payment: "cash", paid: true, send: false,
})).gift_voucher
created.voucher = voucher.id
const VOUCHER = voucher.code

// Daně: dočasný region Rakousko (EUR) s daňovým regionem 20 %, sazbou 10 % pro výrobek
// a kombinovatelnou sazbou 5 % pro Vídeň; doprava do AT za 10 € (jen tyto košíky).
const AT = (await adm("POST", "/admin/regions", { name: `RSCART Rakousko ${RUN}`, currency_code: "eur", countries: ["at"], automatic_taxes: true, payment_providers: ["pp_system_default"] })).region.id
created.region = AT
const atTax = (await adm("POST", "/admin/tax-regions", { country_code: "at", provider_id: "tp_system", default_tax_rate: { rate: 20, code: "RSCART-AT20", name: "AT 20 %" } })).tax_region
created.taxRegions = [atTax.id]
const wien = (await adm("POST", "/admin/tax-regions", { country_code: "at", province_code: "at-9", parent_id: atTax.id, default_tax_rate: { rate: 5, code: "RSCART-W5", name: "Wien 5 %", is_combinable: true } })).tax_region
created.taxRegions.unshift(wien.id)
const prodRate = (await adm("POST", "/admin/tax-rates", { tax_region_id: atTax.id, rate: 10, code: "RSCART-ATP10", name: "AT výrobek 10 %", rules: [{ reference: "product", reference_id: P1 }] })).tax_rate
created.taxRates = [prodRate.id]
const shipSet = (await q(`select id from fulfillment_set where type = 'shipping' and deleted_at is null order by created_at limit 1`))[0].id
const zoneSet = (await adm("POST", `/admin/fulfillment-sets/${shipSet}/service-zones`, { name: `RSCART AT ${RUN}`, geo_zones: [{ type: "country", country_code: "at" }] })).fulfillment_set
const atZone = zoneSet.service_zones.find((z) => z.name === `RSCART AT ${RUN}`).id
created.zone = { set: shipSet, id: atZone }
const atOption = (await adm("POST", "/admin/shipping-options", {
  name: `RSCART doprava AT ${RUN}`, service_zone_id: atZone, shipping_profile_id: profile, provider_id: "ceska-posta-fulfillment_balikovna",
  price_type: "flat", type: { label: "AT", description: "Test", code: `rscart-at-${RUN}` }, data: { id: "cp-address", service_code: "DR" },
  prices: [{ currency_code: "eur", amount: 10 }],
  rules: [{ attribute: "enabled_in_store", operator: "eq", value: "true" }, { attribute: "is_return", operator: "eq", value: "false" }],
})).shipping_option
created.option = atOption.id

// Doprava do zahraničí (ČP, počítaná cena): region Německo (EUR), zóna DE + AT + SK, data volby jako
// z administrace (ruční cena AT, živý ceník SK, záloha z tabulky pro DE, kurz EUR). Výrobky s hmotností.
const DE = (await adm("POST", "/admin/regions", { name: `RSCART Německo ${RUN}`, currency_code: "eur", countries: ["de"], payment_providers: ["pp_system_default"] })).region.id
created.regions = [DE]
const intlZone = (await adm("POST", `/admin/fulfillment-sets/${shipSet}/service-zones`, { name: `RSCART Zahraničí ${RUN}`, geo_zones: ["de", "at", "sk"].map((c) => ({ type: "country", country_code: c })) }))
  .fulfillment_set.service_zones.find((z) => z.name === `RSCART Zahraničí ${RUN}`).id
const czZone = (await adm("POST", `/admin/fulfillment-sets/${shipSet}/service-zones`, { name: `RSCART CZ počítaná ${RUN}`, geo_zones: [{ type: "country", country_code: "cz" }] }))
  .fulfillment_set.service_zones.find((z) => z.name === `RSCART CZ počítaná ${RUN}`).id
created.zones = [intlZone, czZone]
const calcOption = async (name, zone, data, code) => (await adm("POST", "/admin/shipping-options", {
  name, service_zone_id: zone, shipping_profile_id: profile, provider_id: "ceska-posta-fulfillment_balikovna", price_type: "calculated", prices: [],
  type: { label: name, description: "Test", code: `${code}-${RUN}` }, data,
  rules: [{ attribute: "enabled_in_store", operator: "eq", value: "true" }, { attribute: "is_return", operator: "eq", value: "false" }],
})).shipping_option.id
so.intl = await calcOption("Česká pošta – na adresu zahraničí", intlZone, {
  id: "cp-international", service_code: "INT", international: true, countries: ["de", "at", "sk"], overrides_czk: { at: 650 },
  services: [], parcel_weight_kg: 2.5, packaging_kg: 0.4, currency_by_country: { de: "eur", at: "eur", sk: "eur" },
  rates: { EUR: { amount: 1, rate: 24.285 } }, rates_date: "04.12.2026 #235", markup_percent: 2,
  cenik_zive: { fetched_at: "2026-12-04T01:00:00.000Z", countries: { sk: { "EMS do zahraničí": [[1, 420], [5, 610], [10, 905]], "Obchodní balík do zahraničí": [[2, 310], [10, 515]] } } },
}, "rscart-intl")
so.czCalc = await calcOption(`RSCART ČP počítaná ${RUN}`, czZone, { id: "cp-address", service_code: "DR", rates: { small: 95, large: 145, fragile: 55 } }, "rscart-czcalc")
so.boxCalc = await calcOption(`RSCART Balíkovna počítaná ${RUN}`, czZone, { id: "balikovna", service_code: "NB" }, "rscart-boxcalc")
created.options = [so.intl, so.czCalc, so.boxCalc]
// Pevná cena s pravidly na součet položek (`item_total`): 150 Kč, od 1000 Kč 99 Kč, od 2000 Kč zdarma.
so.freeFrom = (await adm("POST", "/admin/shipping-options", {
  name: `RSCART zdarma od 2000 ${RUN}`, service_zone_id: czZone, shipping_profile_id: profile, provider_id: "ceska-posta-fulfillment_balikovna", price_type: "flat",
  type: { label: "Zdarma od 2000", description: "Test", code: `rscart-free-${RUN}` }, data: { id: "cp-address", service_code: "DR" },
  prices: [
    { currency_code: "czk", amount: 150 },
    { currency_code: "czk", amount: 99, rules: [{ attribute: "item_total", operator: "gte", value: 1000 }, { attribute: "item_total", operator: "lt", value: 2000 }] },
    { currency_code: "czk", amount: 0, rules: [{ attribute: "item_total", operator: "gte", value: 2000 }] },
  ],
  rules: [{ attribute: "enabled_in_store", operator: "eq", value: "true" }, { attribute: "is_return", operator: "eq", value: "false" }],
})).shipping_option.id
created.options.push(so.freeFrom)
// Balíčky (modul bundled-product): každý výrobek smí být jen v jednom balíčku.
const bundleComp = async (name, czk, eur, opts = {}) => product(`Balicek ${name}`, { czk, eur, ...opts })
fx.bc1 = await bundleComp("A", 240, 10)
fx.bc2 = await bundleComp("B", 515, 21)
fx.bc3 = await bundleComp("C", 333, 13)
fx.bc5 = await bundleComp("E", 150, 6, { manage: true, backorder: false, stock: 3 })
{
  const { product: p } = await adm("POST", "/admin/products", {
    title: `RSCART Balicek D ${RUN}`, handle: `rscart-balicek-d-${RUN}`, status: "published", shipping_profile_id: profile, sales_channels: [{ id: sc }],
    options: [{ title: "Barva", values: ["Modrá", "Zelená"] }],
    variants: [
      { title: "Modrá", options: { Barva: "Modrá" }, prices: [{ amount: 420, currency_code: "czk" }, { amount: 17, currency_code: "eur" }] },
      { title: "Zelená", options: { Barva: "Zelená" }, prices: [{ amount: 460, currency_code: "czk" }, { amount: 19, currency_code: "eur" }] },
    ],
  })
  created.products.push(p.id)
  fx.bc4 = { product: p.id, variants: p.variants.map((v) => v.id) }
}
created.bundles = []
const bundle = async (title, pricing_mode, items, { discount_percentage, czk = 999, eur = 40, discountable = true } = {}) => {
  const { bundled_product: b } = await adm("POST", "/admin/bundled-products", {
    title: `RSCART ${title} ${RUN}`, pricing_mode, ...(discount_percentage ? { discount_percentage } : {}),
    product: { title: `RSCART balíček ${title} ${RUN}`, status: "published", discountable, shipping_profile_id: profile,
      options: [{ title: "Balíček", values: ["Výchozí"] }],
      variants: [{ title: "Výchozí", options: { "Balíček": "Výchozí" }, prices: [{ amount: czk, currency_code: "czk" }, { amount: eur, currency_code: "eur" }] }] },
    items,
  })
  created.bundles.push(b.id)
  const links = await q(`select l.bundle_item_id, l.product_id from bundledproduct_bundle_item_product_product l join bundle_item i on i.id = l.bundle_item_id where i.bundle_id = $1 and l.deleted_at is null`, [b.id])
  return { id: b.id, item: Object.fromEntries(links.map((l) => [l.product_id, l.bundle_item_id])) }
}
fx.bSale = await bundle("Sleva", "component_sum_discount", [
  { product_id: fx.bc1.product, quantity: 2, display_order: 1 },
  { product_id: fx.bc2.product, quantity: 1, display_order: 0, variant_mode: "fixed_variant", fixed_variant_id: fx.bc2.variant },
], { discount_percentage: 15 })
fx.bFixed = await bundle("Pevna", "fixed_price", [
  { product_id: fx.bc4.product, quantity: 1 },
  { product_id: fx.bc3.product, quantity: 2, variant_mode: "fixed_variant", fixed_variant_id: fx.bc3.variant },
], { czk: 1111, eur: 44 })
fx.bSum = await bundle("Soucet", "component_sum", [{ product_id: fx.bc5.product, quantity: 1 }], { discountable: false })
fx.light = await product("Lehke", { weight: 450, czk: 300, eur: 12 })
fx.heavy = await product("Tezke", { weight: 1800, czk: 900, eur: 37, metadata: { shipping_class: "velke" } })
fx.noWeight = await product("Bez vahy", { czk: 200, eur: 8 })

// ── scénáře ───────────────────────────────────────────────────────────────────────────
const SF_FIELDS = encodeURIComponent("*items, *region, *items.product, *items.variant, *items.thumbnail, *items.metadata, +items.total, +items.is_discountable, +items.compare_at_unit_price, *promotions, +shipping_methods.name, +items.product.categories.handle, +items.product.metadata")
const SO_FIELDS = encodeURIComponent("+data,+service_zone.fulfillment_set.type,*service_zone.fulfillment_set.location.address")

/** Kontext jednoho běhu scénáře (A nebo B). */
const ctx = (base, side, expect) => {
  const steps = []
  const c = {
    side, base, cart: null, other: null,
    email: `rscart-${RUN}-${side}@localhost.test`,
    customer: side === "a" ? custA : custB,
    async req(step, method, p, opts = {}) {
      const res = await call(opts.base ?? base, method, p, opts)
      steps.push({ step, res, expect: opts.expect === undefined ? expect : opts.expect })
      const id = res.body?.cart?.id ?? res.body?.cart?.cart?.id ?? res.body?.parent?.id
      if (id) created.carts.add(id)
      return res
    },
    async create(step, body = { region_id: CZ, metadata: { locale: "cs", country_code: "cz" } }, opts) {
      const r = await c.req(step, "POST", "/store/carts", { body, ...opts })
      c.cart = r.body?.cart?.id
      return r
    },
    get: (step, fields = SF_FIELDS, opts) => c.req(step, "GET", `/store/carts/${c.cart}${fields ? `?fields=${fields}` : ""}`, opts),
    getDefault: (step, opts) => c.req(step, "GET", `/store/carts/${c.cart}`, opts),
    addCustom: (step, variant_id, quantity = 1, metadata = {}, opts) => c.req(step, "POST", `/store/carts/${c.cart}/line-items-custom`, { body: { variant_id, quantity, metadata }, ...opts }),
    add: (step, variant_id, quantity = 1, opts) => c.req(step, "POST", `/store/carts/${c.cart}/line-items`, { body: { variant_id, quantity }, ...opts }),
    update: (step, body, opts) => c.req(step, "POST", `/store/carts/${c.cart}`, { body, ...opts }),
    item: async (pred) => {
      const r = await call(base, "GET", `/store/carts/${c.cart}?fields=items.id,items.variant_id,items.metadata,items.title`)
      return (r.body.cart?.items ?? []).find(pred)
    },
    steps,
  }
  return c
}

const scenarios = []
const scenario = (name, fn, opts = {}) => scenarios.push({ name, fn, opts })

scenario("založení CZ jako obchod (region + metadata) + výchozí pole", async (c) => {
  await c.create("create")
  await c.getDefault("GET výchozí")
})
scenario("založení SK/EUR s e-mailem a adresou", async (c) => {
  await c.create("create", { region_id: SK, email: c.email, shipping_address: { first_name: "Ján", city: "Bratislava", country_code: "sk", postal_code: "81101" }, metadata: { locale: "sk" } })
  await c.get("GET obchod")
})
scenario("založení s položkami a kódem akce", async (c) => {
  await c.create("create", { region_id: CZ, items: [{ variant_id: V1, quantity: 2 }, { variant_id: V2, quantity: 1 }], promo_codes: [C.pct] })
  await c.get("GET obchod")
})
scenario("chyby založení: neznámý kód, neznámé pole, špatný e-mail, region, varianta", async (c) => {
  await c.req("neexistující kód", "POST", "/store/carts", { body: { region_id: CZ, promo_codes: ["RSCART-NEEXISTUJE"] } })
  await c.req("neznámé pole", "POST", "/store/carts", { body: { region_id: CZ, nesmysl: 1 } })
  await c.req("špatný e-mail", "POST", "/store/carts", { body: { region_id: CZ, email: "nope" } })
  await c.req("neexistující region", "POST", "/store/carts", { body: { region_id: "reg_neni" } })
  await c.req("neexistující varianta", "POST", "/store/carts", { body: { region_id: CZ, items: [{ variant_id: "variant_neni", quantity: 1 }] } })
  await c.req("množství 0", "POST", "/store/carts", { body: { region_id: CZ, items: [{ variant_id: V1, quantity: 0 }] } })
})
scenario("vlastní přidání (line-items-custom) + balné + sloučení stejné varianty", async (c) => {
  await c.create("create")
  await c.addCustom("přidání 2 ks", V1, 2)
  await c.get("GET (balné vznikne)")
  await c.addCustom("přidání stejné varianty", V1, 1)
  await c.get("GET po sloučení")
  await c.getDefault("GET výchozí")
})
scenario("nativní přidání výprodejové varianty (compare_at) + množství", async (c) => {
  await c.create("create")
  await c.add("přidání výprodej", saleVariant, 1)
  await c.get("GET")
  const it = await c.item((i) => i.variant_id === saleVariant)
  await c.req("množství 3", "POST", `/store/carts/${c.cart}/line-items/${it?.id}`, { body: { quantity: 3 } })
  await c.get("GET po změně")
})
scenario("množství 0 a smazání položky (balné odejde s výrobkem)", async (c) => {
  await c.create("create")
  await c.addCustom("přidání A", V1, 1)
  await c.addCustom("přidání B", V2, 2)
  await c.get("GET")
  const a = await c.item((i) => i.variant_id === V1)
  await c.req("množství 0", "POST", `/store/carts/${c.cart}/line-items/${a?.id}`, { body: { quantity: 0 } })
  const b = await c.item((i) => i.variant_id === V2)
  await c.req("DELETE položky", "DELETE", `/store/carts/${c.cart}/line-items/${b?.id}`)
  await c.get("GET prázdný")
})
scenario("balné nejde upravit ani smazat", async (c) => {
  await c.create("create")
  await c.addCustom("přidání", V1, 1)
  await c.get("GET")
  const p = await c.item((i) => i.metadata?.packaging_fee)
  await c.req("POST balné", "POST", `/store/carts/${c.cart}/line-items/${p?.id}`, { body: { quantity: 5 } })
  await c.req("DELETE balné", "DELETE", `/store/carts/${c.cart}/line-items/${p?.id}`)
})
scenario("EUR košík: položky, balné kurzem ČNB, kód jen pro EUR", async (c) => {
  await c.create("create", { region_id: SK, metadata: { locale: "sk", country_code: "sk" } })
  await c.addCustom("přidání", V1, 2)
  await c.addCustom("přidání křehké", fx.fragile.variant, 1)
  await c.get("GET")
  await c.update("kód EUR", { promo_codes: [C.eur] })
  await c.get("GET s akcí")
})
scenario("promo: procentní kód na celý košík + odebrání", async (c) => {
  await c.create("create")
  await c.addCustom("přidání A", V1, 2)
  await c.addCustom("přidání B", V2, 1)
  await c.get("GET (balné)")
  await c.update("promo_codes [pct]", { promo_codes: [C.pct] })
  await c.get("GET s akcí")
  await c.req("DELETE promotions", "DELETE", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [C.pct] } })
  await c.get("GET bez akce")
})
scenario("promo: pevná sleva na vybrané výrobky (pravidlo cíle, max 2 ks) + vyloučený výrobek", async (c) => {
  await c.create("create")
  await c.addCustom("přidání cílového", V1, 3)
  await c.addCustom("přidání bez slev", fx.noPromo.variant, 1)
  await c.addCustom("přidání jiného", V3, 1)
  await c.get("GET")
  await c.req("POST promotions", "POST", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [C.fixed] } })
  await c.get("GET s akcí")
})
scenario("promo: neplatný a vypnutý kód", async (c) => {
  await c.create("create")
  await c.addCustom("přidání", V1, 1)
  await c.update("neexistující kód", { promo_codes: ["RSCART-NIC"] })
  await c.update("vypnutý kód (tiše zmizí)", { promo_codes: [C.off] })
  await c.req("POST promotions prázdné", "POST", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [] } })
  await c.req("POST promotions špatné tělo", "POST", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: "x" } })
})
scenario("promo: sleva včetně DPH (tax inclusive, pevná částka)", async (c) => {
  await c.create("create")
  await c.addCustom("přidání A", V1, 1)
  await c.addCustom("přidání B", V3, 2)
  await c.update("kód incl", { promo_codes: [C.incl] })
  await c.get("GET")
})
scenario("promo: automatická akce podle e-mailu", async (c) => {
  await c.create("create", { region_id: CZ, email: c.email })
  await c.addCustom("přidání", V1, 2)
  await c.get("GET s automatickou akcí")
  await c.update("e-mail jinam (akce odejde)", { email: `rscart-${RUN}-x${c.side}@localhost.test` })
  await c.get("GET bez akce")
})
scenario("promo buyget: kup 2, třetí zdarma (nejvýš 2×) + změny množství", async (c) => {
  await c.create("create")
  await c.addCustom("přidání 3 ks", V1, 3)
  await c.update("kód buyget", { promo_codes: [C.bg] })
  await c.get("GET 1 ks zdarma")
  const it = await c.item((i) => i.variant_id === V1)
  await c.req("množství 7", "POST", `/store/carts/${c.cart}/line-items/${it?.id}`, { body: { quantity: 7 } })
  await c.get("GET 2 ks zdarma (strop)")
  await c.req("množství 2", "POST", `/store/carts/${c.cart}/line-items/${it?.id}`, { body: { quantity: 2 } })
  await c.get("GET bez slevy (chybí kus k darování)")
})
scenario("promo buyget: kup P1, P2 za půl + procentní kód (pořadí akcí) + odebrání", async (c) => {
  await c.create("create")
  await c.addCustom("přidání P1", V1, 1)
  await c.addCustom("přidání P2 2 ks", V2, 2)
  await c.req("POST promotions", "POST", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [C.pct, C.bgHalf] } })
  await c.get("GET dvě akce")
  await c.req("DELETE buyget", "DELETE", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [C.bgHalf] } })
  await c.get("GET jen procenta")
})
scenario("promo buyget: dvě akce sdílí kusy, pevná částka (CZK) a v EUR košíku nic", async (c) => {
  await c.create("create")
  await c.addCustom("přidání P1 4 ks", V1, 4)
  await c.addCustom("přidání P2 3 ks", V2, 3)
  await c.update("dva kódy buyget", { promo_codes: [C.bg, C.bgFix, C.bgHalf] })
  await c.get("GET")
  await c.update("do SK (EUR)", { region_id: SK })
  await c.addCustom("přidání P1 v EUR", V1, 2)
  await c.addCustom("přidání P2 v EUR", V2, 1)
  await c.update("kódy v EUR", { promo_codes: [C.bgFix, C.bgHalf] })
  await c.get("GET EUR")
})
scenario("promo buyget: automatická podle e-mailu (kup P2, 2 ks za 80 %)", async (c) => {
  await c.create("create", { region_id: CZ, email: `rscart-${RUN}-bg${c.side}@localhost.test` })
  await c.addCustom("přidání P2", V2, 1)
  await c.addCustom("přidání P1 3 ks", V1, 3)
  await c.get("GET s automatickou buyget")
  await c.update("e-mail jinam", { email: `rscart-${RUN}-x${c.side}@localhost.test` })
  await c.get("GET bez ní")
})
const ADDR = (cc, extra = {}) => ({ shipping_address: { first_name: "Rs", last_name: "Cart", address_1: "Str 1", city: "Město", postal_code: "10115", country_code: cc, ...extra } })
const calc = (c, step, option, body = { cart_id: c.cart }, q = "") => c.req(step, "POST", `/store/shipping-options/${option}/calculate${q}`, { body })
scenario("zahraničí DE (EUR): hmotnost výrobků, nejlevnější služba ČP, název dopravy, přepočet", async (c) => {
  await c.create("create", { region_id: DE, ...ADDR("de"), metadata: { locale: "de", country_code: "de" } })
  await c.addCustom("lehký 2 ks", fx.light.variant, 2)
  await c.addCustom("těžký", fx.heavy.variant, 1)
  await c.get("GET (razítka hmotnosti)")
  await c.req("shipping-options", "GET", `/store/shipping-options?cart_id=${c.cart}&fields=${SO_FIELDS}`)
  await calc(c, "calculate", so.intl)
  await c.req("shipping-methods", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.intl } })
  await c.get("GET s dopravou (název služby)")
  await c.addCustom("těžký +6 (jiný stupeň)", fx.heavy.variant, 6)
  await c.get("GET po přepočtu")
  await c.addCustom("bez hmotnosti → průměr", fx.noWeight.variant, 1)
  await c.get("GET průměrná hmotnost")
  await c.getDefault("GET výchozí")
})
scenario("zahraničí AT: ruční cena země (bez služby v názvu)", async (c) => {
  await c.create("create", { region_id: AT, ...ADDR("at") })
  await c.addCustom("lehký", fx.light.variant, 1)
  await calc(c, "calculate", so.intl)
  await c.req("shipping-methods", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.intl } })
  await c.get("GET")
})
scenario("zahraničí SK: živý ceník, moc těžký balík, adresa jinam", async (c) => {
  await c.create("create", { region_id: SK, ...ADDR("sk") })
  await c.addCustom("lehký", fx.light.variant, 1)
  await calc(c, "calculate (Obchodní balík)", so.intl)
  await c.req("shipping-methods", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.intl } })
  await c.get("GET")
  await c.addCustom("těžký 3 ks (EMS / dražší stupeň)", fx.heavy.variant, 3)
  await c.get("GET po přepočtu")
  await calc(c, "calculate 6 ks", so.intl)
  await c.addCustom("těžký +5 (přes 10 kg — bez ceny)", fx.heavy.variant, 5)
  await c.get("GET po neúspěchu")
  await calc(c, "calculate bez ceny", so.intl)
})
scenario("počítaná tuzemská doprava (ČP na adresu, Balíkovna) + calculate", async (c) => {
  await c.create("create", { region_id: CZ, ...ADDR("cz"), metadata: { locale: "cs", country_code: "cz" } })
  await c.addCustom("křehké velké", fx.fragile.variant, 1)
  await c.addCustom("lehký", fx.light.variant, 2)
  await c.get("GET (razítka)")
  await calc(c, "calculate ČP", so.czCalc)
  await calc(c, "calculate Balíkovna s daty", so.boxCalc, { cart_id: c.cart, data: { point_id: "1" } })
  await calc(c, "calculate pevné volby (cp-address)", so["cp-address"])
  await calc(c, "calculate s fields", so.czCalc, { cart_id: c.cart }, `?fields=${encodeURIComponent("id,data,*type")}`)
  await c.req("shipping-methods ČP počítaná", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.czCalc } })
  await c.get("GET s počítanou dopravou")
  await c.req("shipping-methods Balíkovna počítaná", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.boxCalc } })
  await c.get("GET")
  await c.req("shipping-methods zahraničí do CZ", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.intl } })
})
scenario("calculate: chyby (osobní odběr, neznámá volba, košík, tělo, parametry)", async (c) => {
  await c.create("create", { region_id: CZ, ...ADDR("cz") })
  await calc(c, "osobní odběr (poskytovatel bez ceny)", so["personal-pickup"])
  await calc(c, "neznámá volba", "so_neni")
  await calc(c, "neznámý košík", so.czCalc, { cart_id: "cart_neni" })
  await calc(c, "bez cart_id", so.czCalc, {})
  await calc(c, "data není objekt", so.czCalc, { cart_id: c.cart, data: 5 })
  await calc(c, "neznámý parametr", so.czCalc, { cart_id: c.cart }, "?x=1")
  await calc(c, "neznámé pole", so.czCalc, { cart_id: c.cart }, "?fields=nesmysl")
  await c.req("bez klíče", "POST", `/store/shipping-options/${so.czCalc}/calculate`, { body: { cart_id: c.cart }, pk: false })
})
const lib = (c, step, body, opts) => c.req(step, "POST", `/store/carts/${c.cart}/line-item-bundles`, { body, ...opts })
scenario("balíčky: sleva 15 % rozpočítaná do cen, pevná varianta, 2 balíčky, odebrání", async (c) => {
  await c.create("create")
  await lib(c, "přidání 2× balíček", { bundle_id: fx.bSale.id, quantity: 2, items: [{ item_id: fx.bSale.item[fx.bc1.product], variant_id: fx.bc1.variant }] })
  await c.get("GET")
  await lib(c, "znovu 1× (nová skupina)", { bundle_id: fx.bSale.id, items: [{ item_id: fx.bSale.item[fx.bc1.product], variant_id: fx.bc1.variant }] })
  await c.get("GET 3 balíčky")
  await c.req("DELETE balíček", "DELETE", `/store/carts/${c.cart}/line-item-bundles/${fx.bSale.id}`)
  await c.get("GET bez balíčku")
  await c.req("DELETE neexistující", "DELETE", `/store/carts/${c.cart}/line-item-bundles/bundle_neni`)
})
scenario("balíčky: pevná cena (EUR košík), výběr varianty, množství 0 → 1", async (c) => {
  await c.create("create", { region_id: SK, metadata: { locale: "sk" } })
  await lib(c, "přidání (zelená)", { bundle_id: fx.bFixed.id, quantity: 0, items: [{ item_id: fx.bFixed.item[fx.bc4.product], variant_id: fx.bc4.variants[1] }] })
  await c.get("GET EUR")
  await c.update("do CZ (ceny přepočte)", { region_id: CZ })
  await lib(c, "přidání v CZK (modrá)", { bundle_id: fx.bFixed.id, items: [{ item_id: fx.bFixed.item[fx.bc4.product], variant_id: fx.bc4.variants[0] }] })
  await c.get("GET CZK")
})
scenario("balíčky: součet bez slevy, balíček „bez slev. kódů“ + procentní kód, sklad", async (c) => {
  await c.create("create")
  await lib(c, "přidání", { bundle_id: fx.bSum.id, items: [{ item_id: fx.bSum.item[fx.bc5.product], variant_id: fx.bc5.variant }] })
  await c.update("kód procent", { promo_codes: [C.pct] })
  await c.get("GET")
  await lib(c, "5× (sklad 3)", { bundle_id: fx.bSum.id, quantity: 5, items: [{ item_id: fx.bSum.item[fx.bc5.product], variant_id: fx.bc5.variant }] })
})
scenario("balíčky v obchodě: /store/bundle-products (měny, regiony, detail, chyby)", async (c) => {
  for (const [step, qs] of [["CZK + region CZ", `currency_code=czk&region_id=${CZ}`], ["EUR + region SK", `currency_code=eur&region_id=${SK}`], ["jen CZK", "currency_code=czk"], ["bez měny", ""], ["neznámá měna", "currency_code=usd"]]) {
    await c.req(`seznam ${step}`, "GET", `/store/bundle-products${qs ? `?${qs}` : ""}`)
  }
  for (const [name, b] of [["sleva", fx.bSale], ["pevná", fx.bFixed], ["součet", fx.bSum]]) {
    await c.req(`detail ${name}`, "GET", `/store/bundle-products/${b.id}?currency_code=czk&region_id=${CZ}`)
  }
  await c.req("detail EUR", "GET", `/store/bundle-products/${fx.bFixed.id}?currency_code=eur`)
  await c.req("detail neexistuje", "GET", "/store/bundle-products/bundle_neni?currency_code=czk")
  await c.req("bez klíče", "GET", "/store/bundle-products?currency_code=czk", { pk: false })
})
scenario("balíčky: chyby výběru a těla", async (c) => {
  await c.create("create")
  const A1 = fx.bSale.item[fx.bc1.product], A2 = fx.bSale.item[fx.bc2.product]
  await lib(c, "neznámý balíček", { bundle_id: "bundle_neni" })
  await lib(c, "bez výběru varianty", { bundle_id: fx.bSale.id })
  await lib(c, "dvakrát tatáž položka", { bundle_id: fx.bSale.id, items: [{ item_id: A1, variant_id: fx.bc1.variant }, { item_id: A1, variant_id: fx.bc1.variant }] })
  await lib(c, "položka z jiného balíčku", { bundle_id: fx.bSale.id, items: [{ item_id: "bi_neni", variant_id: fx.bc1.variant }] })
  await lib(c, "přepsání pevné varianty", { bundle_id: fx.bSale.id, items: [{ item_id: A1, variant_id: fx.bc1.variant }, { item_id: A2, variant_id: fx.bc1.variant }] })
  await lib(c, "cizí varianta", { bundle_id: fx.bSale.id, items: [{ item_id: A1, variant_id: fx.bc2.variant }] })
  await lib(c, "množství 1,5", { bundle_id: fx.bSale.id, quantity: 1.5, items: [{ item_id: A1, variant_id: fx.bc1.variant }] })
  await lib(c, "záporné množství", { bundle_id: fx.bSale.id, quantity: -2, items: [{ item_id: A1, variant_id: fx.bc1.variant }] })
  await lib(c, "bez bundle_id", { items: [] })
  await lib(c, "items není pole", { bundle_id: fx.bSale.id, items: "x" })
  await lib(c, "položka bez variant_id", { bundle_id: fx.bSale.id, items: [{ item_id: A1 }] })
  await lib(c, "množství text", { bundle_id: fx.bSale.id, quantity: "2" })
  await c.req("neznámý košík", "POST", "/store/carts/cart_neni/line-item-bundles", { body: { bundle_id: fx.bSale.id } })
  await c.get("GET beze změny")
})
scenario("doprava: volby pro košík (pole obchodu i výchozí)", async (c) => {
  await c.create("create")
  await c.addCustom("přidání", V1, 1)
  await c.req("shipping-options obchod", "GET", `/store/shipping-options?cart_id=${c.cart}&fields=${SO_FIELDS}`)
  await c.req("shipping-options výchozí", "GET", `/store/shipping-options?cart_id=${c.cart}`)
  await c.req("shipping-options bez cart_id", "GET", `/store/shipping-options`)
  await c.req("shipping-options neznámý košík", "GET", `/store/shipping-options?cart_id=cart_neni`)
})
for (const code of ["personal-pickup", "cp-address", "balikovna", "cp-fragile"]) {
  scenario(`doprava: ${code} (cena, data poskytovatele)`, async (c) => {
    await c.create("create")
    await c.addCustom("přidání", fx.fragile.variant, 1)
    await c.get("GET (razítka zásilky)")
    await c.req("shipping-methods", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so[code], data: { point_id: "12345" } } })
    await c.get("GET s dopravou")
    await c.getDefault("GET výchozí")
  })
}
scenario("doprava: cena podle součtu položek (item_total: 150 / od 1000 / od 2000 zdarma)", async (c) => {
  const opts = (step) => c.req(step, "GET", `/store/shipping-options?cart_id=${c.cart}&fields=${SO_FIELDS}`)
  await c.create("create")
  await c.update("adresa CZ", { shipping_address: { first_name: "Rs", last_name: "Cart", address_1: "Ulice 1", city: "Praha", postal_code: "11000", country_code: "cz" } })
  await c.addCustom("přidání 1 ks", fx.light.variant, 1)
  await opts("volby pod 1000")
  await c.req("doprava 150", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.freeFrom } })
  const it = await c.item((i) => i.variant_id === fx.light.variant)
  await c.req("4 ks (přes 1000)", "POST", `/store/carts/${c.cart}/line-items/${it.id}`, { body: { quantity: 4 } })
  await opts("volby od 1000")
  await c.req("8 ks (přes 2000)", "POST", `/store/carts/${c.cart}/line-items/${it.id}`, { body: { quantity: 8 } })
  await opts("volby od 2000")
  await c.req("doprava znovu (zdarma)", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.freeFrom } })
  await c.get("GET zdarma")
  await c.req("zpět na 1 ks", "POST", `/store/carts/${c.cart}/line-items/${it.id}`, { body: { quantity: 1 } })
  await c.get("GET po snížení")
})
scenario("doprava: výměna dopravy + sleva na dopravu", async (c) => {
  await c.create("create")
  await c.addCustom("přidání", V1, 1)
  await c.req("cp-address", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so["cp-address"] } })
  await c.req("balíkovna místo ní", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.balikovna } })
  await c.update("kód na dopravu", { promo_codes: [C.ship] })
  await c.get("GET")
  await c.req("volba z jiné země", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so["cp-address-sk"] } })
  await c.req("neexistující volba", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: "so_neni" } })
})
scenario("adresa: změna v regionu, země mimo region, fakturační, e-mail hosta", async (c) => {
  await c.create("create")
  await c.addCustom("přidání", V1, 1)
  await c.update("doručovací adresa", { shipping_address: { first_name: "Jana", last_name: "Nová", address_1: "Ulice 5", city: "Brno", postal_code: "60200", country_code: "cz", phone: "+420777" } })
  await c.update("země mimo region", { shipping_address: { country_code: "sk" } })
  await c.update("fakturační + e-mail", { billing_address: { company: "Firma", address_1: "Jinde 1", city: "Praha", country_code: "cz" }, email: c.email })
  await c.get("GET")
  await c.getDefault("GET výchozí")
})
scenario("adresa SK v EUR košíku s dopravou (doprava zůstane / odejde)", async (c) => {
  await c.create("create", { region_id: SK })
  await c.addCustom("přidání", V1, 1)
  await c.req("doprava SK", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so["cp-address-sk"] } })
  await c.update("adresa SK", { shipping_address: { city: "Košice", postal_code: "04001", country_code: "sk" } })
  await c.get("GET")
})
scenario("region CZ → SK (vlastní ceny odejdou) a zpět", async (c) => {
  await c.create("create")
  await c.addCustom("přidání", V1, 1)
  await c.add("nativní přidání", V2, 1)
  await c.req("doprava", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so["cp-address"] } })
  await c.update("region SK", { region_id: SK })
  await c.get("GET po změně regionu")
  await c.update("region zpět CZ", { region_id: CZ })
  await c.get("GET")
})
scenario("metadata košíku (souhlas, jazyk) + locale", async (c) => {
  await c.create("create")
  await c.update("metadata", { metadata: { locale: "cs", country_code: "cz", terms_accepted_at: "2026-12-05T10:00:00.000Z" } })
  await c.update("metadata null", { metadata: null })
  await c.update("locale", { locale: "cs-CZ" })
  await c.getDefault("GET")
})
scenario("přihlášený zákazník: založení s tokenem + převzetí košíku", async (c) => {
  await c.create("create s tokenem", undefined, { token: c.customer.token })
  await c.get("GET", SF_FIELDS + ",*customer")
  await c.create("create host")
  await c.addCustom("přidání", V1, 1)
  await c.req("převzetí /customer", "POST", `/store/carts/${c.cart}/customer`, { body: {}, token: c.customer.token })
  await c.get("GET po převzetí", SF_FIELDS + ",*customer")
  await c.req("převzetí bez tokenu", "POST", `/store/carts/${c.cart}/customer`, { body: {} })
  await c.req("převzetí neznámé pole", "POST", `/store/carts/${c.cart}/customer`, { body: { x: 1 }, token: c.customer.token })
})
scenario("dárkový poukaz s vlastní částkou: přidání, nastavení, elektronický, drop-shipping", async (c) => {
  await c.create("create")
  await c.addCustom("přidání poukazu (nenastavený)", voucherCustom, 1)
  await c.get("GET (0 Kč)")
  const v = await c.item((i) => i.variant_id === voucherCustom)
  await c.req("doprava", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so["cp-address"] } })
  await c.req("nastavení: špatná částka", "POST", `/store/carts/${c.cart}/line-items/${v?.id}/gift-voucher`, { body: { kind: "electronic", amount: 450 } })
  await c.req("nastavení: elektronický 1500", "POST", `/store/carts/${c.cart}/line-items/${v?.id}/gift-voucher`, { body: { kind: "electronic", amount: "1500", recipient_name: " Eva ", recipient_email: "eva@example.com", dedication: "Pro Evu" } })
  await c.get("GET po nastavení")
  await c.req("drop-shipping", "POST", `/store/carts/${c.cart}/drop-shipping`)
  await c.get("GET bez dopravy")
  await c.req("nastavení: není poukaz", "POST", `/store/carts/${c.cart}/line-items/cali_neni/gift-voucher`, { body: { kind: "physical" } })
})
scenario("dárkový poukaz pevný (vytištěný) + vlastní částka přímo z adresy", async (c) => {
  await c.create("create")
  await c.addCustom("přidání pevného", voucherFixed, 1)
  const v = await c.item((i) => i.variant_id === voucherFixed)
  await c.req("nastavení: vytištěný", "POST", `/store/carts/${c.cart}/line-items/${v?.id}/gift-voucher`, { body: { kind: "physical", recipient_email: "x@y.cz" } })
  await c.addCustom("vlastní částka v metadatech", voucherCustom, 1, { voucher_amount: 700 })
  await c.addCustom("vlastní částka mimo meze", voucherCustom, 1, { voucher_amount: 50 })
  await c.add("nativní přidání poukazu (bez částky)", voucherCustom, 1)
  await c.get("GET")
})
scenario("zakázka: 2 kusy = 2 řádky, zadání po kusech (brief), poučení", async (c) => {
  await c.create("create")
  await c.addCustom("přidání 2 ks zakázky", mtoVariant, 2, { made_to_order: { note: "x" } })
  await c.get("GET")
  const it = await c.item((i) => i.variant_id === mtoVariant && String(i.metadata?.made_to_order?.piece_key ?? "").endsWith("-0"))
  await c.req("brief", "POST", `/store/carts/${c.cart}/line-items/${it?.id}/brief`, { body: { note: "  Modrá glazura  ", photos: ["https://img.example.com/a.jpg", "https://img.example.com/a.jpg"] } })
  await c.req("brief poučení", "POST", `/store/carts/${c.cart}/line-items/${it?.id}/brief`, { body: { ack_at: "2026-12-05T10:00:00.000Z" } })
  await c.req("brief špatné tělo", "POST", `/store/carts/${c.cart}/line-items/${it?.id}/brief`, { body: { piece: -1 } })
  await c.req("brief neznámá položka", "POST", `/store/carts/${c.cart}/line-items/cali_neni/brief`, { body: { note: "x" } })
  await c.get("GET po zadání")
})
scenario("cena po domluvě: nativně odmítnuto, vlastní cestou 0 Kč bez balného", async (c) => {
  await c.create("create")
  await c.add("nativní přidání", fx.priceOnRequest.variant, 1)
  await c.addCustom("vlastní přidání", fx.priceOnRequest.variant, 1)
  await c.get("GET")
})
scenario("výrobek na míru (rozměry) + chybějící rozměry", async (c) => {
  await c.create("create")
  await c.addCustom("bez rozměrů", fx.personal.variant, 1)
  await c.addCustom("rozměry 20×30", fx.personal.variant, 1, { height: 20, width: 30 })
  await c.get("GET")
})
scenario("sklad: málo kusů (insufficient_inventory) a navýšení přes sklad", async (c) => {
  await c.create("create")
  await c.add("3 ks ze 2", fx.limited.variant, 3)
  await c.add("2 ks", fx.limited.variant, 2)
  const it = await c.item((i) => i.variant_id === fx.limited.variant)
  await c.req("navýšit na 5", "POST", `/store/carts/${c.cart}/line-items/${it?.id}`, { body: { quantity: 5 } })
  await c.get("GET")
})
scenario("chyby: neznámý košík, položka, parametr, tělo", async (c) => {
  await c.req("GET neexistující", "GET", "/store/carts/cart_neni")
  await c.req("POST neexistující", "POST", "/store/carts/cart_neni", { body: { email: "a@b.cz" } })
  await c.req("line-items neexistující košík", "POST", "/store/carts/cart_neni/line-items", { body: { variant_id: V1, quantity: 1 } })
  await c.create("create")
  await c.req("GET neznámý parametr", "GET", `/store/carts/${c.cart}?nesmysl=1`)
  await c.req("POST neznámé pole", "POST", `/store/carts/${c.cart}`, { body: { nesmysl: 1 } })
  await c.req("POST špatný typ", "POST", `/store/carts/${c.cart}`, { body: { email: 5 } })
  await c.req("line-items bez varianty", "POST", `/store/carts/${c.cart}/line-items`, { body: { quantity: 1 } })
  await c.req("line-items neexistující varianta", "POST", `/store/carts/${c.cart}/line-items`, { body: { variant_id: "variant_neni", quantity: 1 } })
  await c.req("úprava neexistující položky", "POST", `/store/carts/${c.cart}/line-items/cali_neni`, { body: { quantity: 1 } })
  await c.req("úprava bez množství", "POST", `/store/carts/${c.cart}/line-items/cali_neni`, { body: {} })
  await c.req("doprava bez option_id", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: {} })
  await c.req("taxes (bez daňových sazeb)", "POST", `/store/carts/${c.cart}/taxes`, { body: {} })
  await c.req("bez publishable klíče", "GET", `/store/carts/${c.cart}`, { pk: false })
})
scenario("výprodej: kus si drží první košík, druhý je odmítnut", async (c) => {
  await c.create("create 1")
  await c.addCustom("přidání kusu", fx.clearance.variant, 1)
  const first = c.cart
  await c.create("create 2")
  await c.addCustom("druhý košík → odmítnuto", fx.clearance.variant, 1)
  c.cart = first
  await c.addCustom("týž košík znovu (smí)", fx.clearance.variant, 1)
  const it = await c.item((i) => i.variant_id === fx.clearance.variant)
  await c.req("uvolnění (smazání položky)", "DELETE", `/store/carts/${c.cart}/line-items/${it?.id}`)
}, { serialOnly: true })
scenario("Zásilkovna metadata (packeta) a daně ručně", async (c) => {
  await c.create("create")
  await c.update("metadata výdejny", { metadata: { packeta_pickup_point: "4321" }, email: c.email })
  await c.req("GET metadata", "GET", `/store/carts/${c.cart}/metadata`)
  await c.req("taxes", "POST", `/store/carts/${c.cart}/taxes`, { body: {} })
  await c.getDefault("GET")
})

scenario("dárkový poukaz v košíku (kód poukazu, balné a „bez slev“ smí krýt)", async (c) => {
  await c.create("create")
  await c.addCustom("přidání", V1, 1)
  await c.addCustom("přidání bez slev", fx.noPromo.variant, 1)
  await c.get("GET")
  await c.update("kód poukazu", { promo_codes: [VOUCHER] })
  await c.get("GET (balné a výrobek bez slev se překlopí)")
  await c.update("poukaz + procenta", { promo_codes: [VOUCHER, C.pct] })
  await c.get("GET s oběma")
  await c.req("DELETE poukazu", "DELETE", `/store/carts/${c.cart}/promotions`, { body: { promo_codes: [VOUCHER] } })
  await c.get("GET bez poukazu (vlajky zpět)")
})
scenario("daně: region s daní 20 %, sazba výrobku 10 %, Vídeň 5 % + doprava", async (c) => {
  await c.create("create AT", { region_id: AT, email: c.email })
  await c.addCustom("přidání (sazba výrobku)", V1, 1)
  await c.addCustom("přidání (výchozí sazba)", V2, 2)
  await c.get("GET s daněmi")
  await c.req("shipping-options AT", "GET", `/store/shipping-options?cart_id=${c.cart}&fields=${SO_FIELDS}`)
  await c.req("doprava AT", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: atOption.id } })
  await c.update("adresa Vídeň (provincie)", { shipping_address: { city: "Wien", province: "at-9", postal_code: "1010", country_code: "at" } })
  await c.get("GET daně Vídeň")
  await c.update("kód procenta", { promo_codes: [C.pct] })
  await c.req("taxes", "POST", `/store/carts/${c.cart}/taxes`, { body: {} })
  await c.getDefault("GET výchozí")
  await c.update("adresa bez provincie", { shipping_address: { province: null, city: "Graz", postal_code: "8010", country_code: "at" } })
  await c.get("GET")
})
scenario("prodejní kanál: stejný, neexistující", async (c) => {
  await c.create("create s kanálem klíče", { region_id: CZ, sales_channel_id: sc })
  await c.update("update stejný kanál", { sales_channel_id: sc })
  await c.update("update neexistující kanál", { sales_channel_id: "sc_neni" })
  await c.getDefault("GET")
})

// Křížem: košík založený na jednom backendu, upravený druhým (proti cestě jen přes Medusu).
scenario("křížem: z Medusy založený, Rustem upravený", async (c) => {
  await c.create("create (Medusa)", undefined, { base: A, expect: "medusa" })
  await c.addCustom("přidání (Medusa)", V1, 2, {}, { base: A, expect: "medusa" })
  await c.get("GET (Medusa)", SF_FIELDS, { base: A, expect: "medusa" })
  await c.addCustom("přidání", V2, 1)
  await c.update("kód + adresa", { promo_codes: [C.pct], shipping_address: { city: "Ostrava", country_code: "cz" } })
  await c.req("doprava", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so["cp-address"] } })
  await c.get("GET")
}, { cross: "b-only" })
scenario("křížem: z Rustu založený, Medusou upravený", async (c) => {
  await c.create("create")
  await c.addCustom("přidání", V1, 2)
  await c.update("kód", { promo_codes: [C.pct] })
  await c.addCustom("přidání (Medusa)", V3, 1, {}, { base: A, expect: "medusa" })
  await c.req("doprava (Medusa)", "POST", `/store/carts/${c.cart}/shipping-methods`, { body: { option_id: so.balikovna }, base: A, expect: "medusa" })
  await c.get("GET (Medusa)", SF_FIELDS, { base: A, expect: "medusa" })
  await c.get("GET (Rust)", SF_FIELDS, { base: B, expect: "rust" })
}, { cross: "a-only" })

// ── běh ───────────────────────────────────────────────────────────────────────────────
for (const s of scenarios) {
  if (ONLY && !s.name.includes(ONLY)) continue
  // A = celé přes Medusu. B = celé přes Rust; u křížových scénářů jen kroky bez `base`.
  const ca = ctx(A, "a", "medusa")
  try { await s.fn(ca) } catch (e) { console.log(`  (A) výjimka: ${e.message}`) }
  const cb = ctx(B, "b", "rust")
  if (s.opts.cross === "a-only") {
    // B: založení a úpravy přes Rust, kroky s `base: A` jdou do Medusy.
  }
  try { await s.fn(cb) } catch (e) { console.log(`  (B) výjimka: ${e.message}`) }
  // V A-běhu křížových scénářů jdou kroky „Rustem" na Medusu (`base` A) — srovnání = Medusa vs. směs.
  compareSteps(s.name, ca.steps, cb.steps)
}

// ── důkaz: košík z Rustu dokončí Medusa ─────────────────────────────────────────────
if (!ONLY || "dokončení".includes(ONLY) || ONLY === "complete") {
  console.log("\n— dokončení košíku z Rustu v Meduse —")
  const r = async (m, p, body) => call(B, m, p, { body })
  const cart = (await r("POST", "/store/carts", { region_id: CZ, email: `rscart-${RUN}-order@localhost.test`, metadata: { locale: "cs", country_code: "cz" } })).body.cart
  created.carts.add(cart.id)
  await r("POST", `/store/carts/${cart.id}/line-items-custom`, { variant_id: V1, quantity: 2 })
  await r("POST", `/store/carts/${cart.id}`, { shipping_address: { first_name: "Rs", last_name: "Cart", address_1: "Ulice 1", city: "Praha", postal_code: "11000", country_code: "cz", phone: "+420111222333" }, billing_address: { first_name: "Rs", last_name: "Cart", address_1: "Ulice 1", city: "Praha", postal_code: "11000", country_code: "cz" } })
  await r("POST", `/store/carts/${cart.id}/shipping-methods`, { option_id: so["personal-pickup"] })
  const filled = await call(B, "GET", `/store/carts/${cart.id}`)
  const pc = await call(A, "POST", "/store/payment-collections", { body: { cart_id: cart.id } })
  const ses = await call(A, "POST", `/store/payment-collections/${pc.body.payment_collection?.id}/payment-sessions`, { body: { provider_id: "pp_osobni-odber_pickup" } })
  const done = await call(A, "POST", `/store/carts/${cart.id}/complete`)
  const order = done.body.order
  total++
  const ok = done.status === 200 && done.body.type === "order" && order?.total === filled.body.cart.total
    && order.items.length === filled.body.cart.items.length
  if (ok) same++
  else fails.push("dokončení košíku z Rustu v Meduse")
  console.log(`${ok ? "✓" : "✗"} košík ${cart.id} (Rust: ${filled.body.cart.items.length} položky, ${filled.body.cart.total} Kč) → Medusa ${done.status} ${done.body.type ?? done.body.message} ${order?.id ?? ""} total ${order?.total}`)
  if (!ok) console.log(`    kolekce ${pc.status} ${JSON.stringify(pc.body).slice(0, 200)} | relace ${ses.status} ${JSON.stringify(ses.body).slice(0, 200)} | ${JSON.stringify(done.body).slice(0, 400)}`)
  if (order) {
    created.order = order.id
    const ord = (await q(`select o.id, o.status, o.email, (select count(*) from order_item oi where oi.order_id = o.id and oi.deleted_at is null) items from "order" o where o.id = $1`, [order.id]))[0]
    console.log(`  objednávka v DB: ${JSON.stringify(ord)}`)
  }
}

} catch (e) {
  failure = e
  console.log(`\nVÝJIMKA: ${e.stack ?? e}`)
}

// ── úklid ─────────────────────────────────────────────────────────────────────────────
if (!KEEP) {
  const quiet = (label) => (e) => console.log(`  úklid ${label}: ${e.message}`)
  if (created.option) await adm("DELETE", `/admin/shipping-options/${created.option}`).catch(quiet("dopravy"))
  for (const id of created.options ?? []) await adm("DELETE", `/admin/shipping-options/${id}`).catch(quiet("dopravy"))
  for (const id of created.zones ?? []) await adm("DELETE", `/admin/fulfillment-sets/${created.zone?.set}/service-zones/${id}`).catch(quiet("zóny"))
  for (const id of created.regions ?? []) {
    await q(`update cart set deleted_at = now() where region_id = $1 and completed_at is null`, [id])
    await adm("DELETE", `/admin/regions/${id}`).catch(quiet("regionu"))
  }
  if (created.zone) await adm("DELETE", `/admin/fulfillment-sets/${created.zone.set}/service-zones/${created.zone.id}`).catch(quiet("zóny"))
  for (const id of created.taxRates ?? []) await adm("DELETE", `/admin/tax-rates/${id}`).catch(quiet("sazby"))
  for (const id of created.taxRegions ?? []) await adm("DELETE", `/admin/tax-regions/${id}`).catch(quiet("daňového regionu"))
  if (created.region) {
    // Košíky v testovacím regionu napřed (region s košíky nejde smazat čistě).
    await q(`update cart set deleted_at = now() where region_id = $1 and completed_at is null`, [created.region])
    await adm("DELETE", `/admin/regions/${created.region}`).catch(quiet("regionu"))
  }
  if (created.voucher) {
    await adm("POST", `/admin/gift-vouchers/${created.voucher}/actions`, { action: "cancel" }).catch(quiet("poukazu"))
    const pid = (await q(`select promotion_id from gift_voucher where id = $1`, [created.voucher]))[0]?.promotion_id
    if (pid) await adm("DELETE", `/admin/promotions/${pid}`).catch(quiet("akce poukazu"))
    await q(`update gift_voucher set deleted_at = now() where id = $1`, [created.voucher])
  }
  for (const id of created.bundles ?? []) await adm("DELETE", `/admin/bundled-products/${id}`).catch(quiet("balíčku"))
  for (const id of created.promotions) await adm("DELETE", `/admin/promotions/${id}`).catch((e) => console.log(`  úklid akce: ${e.message}`))
  for (const id of created.products) await adm("DELETE", `/admin/products/${id}`).catch((e) => console.log(`  úklid výrobku: ${e.message}`))
  const guests = (await q(`select id from customer where email like $1 and deleted_at is null`, [`rscart-${RUN}-%`])).map((r) => r.id)
  for (const id of new Set([...created.customers, ...guests])) await adm("DELETE", `/admin/customers/${id}`).catch((e) => console.log(`  úklid zákazníka: ${e.message}`))
  const carts = [...created.carts].filter((id) => !id.startsWith("<"))
  if (carts.length) await q(`update cart set deleted_at = now() where id = any($1) and completed_at is null`, [carts])
  if (created.order) await adm("POST", `/admin/orders/${created.order}/cancel`).catch((e) => console.log(`  zrušení objednávky: ${e.message}`))
  console.log(`\núklid: ${created.promotions.length} akcí, ${created.products.length} výrobků, zákazníci, ${carts.length} košíků${created.order ? ", objednávka zrušena" : ""}`)
}
await db.end()

console.log(`\n${same}/${total} shodně`)
if (fails.length || failure) {
  console.log("Rozdíly:\n  " + fails.join("\n  "))
  process.exit(1)
}
