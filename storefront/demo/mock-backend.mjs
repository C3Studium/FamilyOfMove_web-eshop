// Předváděcí náhrada backendu (Medusa Store API) — bez databáze, bez závislostí.
//
// Jen pro ukázku webu klientovi: jeden region (Česko, CZK), katalog z prototypu
// (demo/catalog.mjs), košík a objednávky v paměti procesu (restart = prázdné).
// Účty, recenze výrobků, poukazy a ostatní vlastní cesty backendu vrací
// „není" (404 / 401) — storefront s tím počítá stejně jako s výpadkem.
//
// Spouští ho demo/serve.mjs; samostatně: `node demo/mock-backend.mjs [port]`.

import http from "node:http"
import { randomUUID } from "node:crypto"

import { CATALOG, CATEGORIES, COLORS, SHIPPING } from "./catalog.mjs"

const CURRENCY = "czk"
const NOW = new Date("2026-11-01T10:00:00.000Z")
const IMG = (file) => `/demo/eshop/${file}`

/* ── Region ─────────────────────────────────────────────────────────────── */

const REGION = {
  id: "reg_demo_cz",
  name: "Česko",
  currency_code: CURRENCY,
  automatic_taxes: true,
  is_tax_inclusive: true,
  countries: [
    { id: "cz", iso_2: "cz", iso_3: "cze", num_code: "203", name: "CZECH REPUBLIC", display_name: "Czech Republic", region_id: "reg_demo_cz" },
  ],
  payment_providers: [{ id: "pp_system_default", is_enabled: true }],
  metadata: {},
  created_at: NOW.toISOString(),
  updated_at: NOW.toISOString(),
}

/* ── Katalog ────────────────────────────────────────────────────────────── */

const price = (amount) => ({
  id: `pset_${randomUUID().slice(0, 8)}`,
  is_calculated_price_price_list: false,
  is_calculated_price_tax_inclusive: true,
  calculated_amount: amount,
  calculated_amount_with_tax: amount,
  calculated_amount_without_tax: Math.round((amount / 1.21) * 100) / 100,
  original_amount: amount,
  original_amount_with_tax: amount,
  original_amount_without_tax: Math.round((amount / 1.21) * 100) / 100,
  currency_code: CURRENCY,
  calculated_price: { id: null, price_list_id: null, price_list_type: null, min_quantity: null, max_quantity: null },
  original_price: { id: null, price_list_id: null, price_list_type: null, min_quantity: null, max_quantity: null },
})

const categoryById = Object.fromEntries(CATEGORIES.map((c) => [c.handle, c]))

const PRODUCTS = CATALOG.map((p, index) => {
  const id = `prod_demo_${p.handle.replace(/-/g, "_")}`
  const created = new Date(NOW.getTime() - (20 - p.fresh) * 86400000).toISOString()

  const options = []
  const colorOpt = p.colors.length > 1 ? { id: `opt_${id}_barva`, title: "Barva" } : null
  const sizeOpt = p.sizes.length > 1 || !colorOpt ? { id: `opt_${id}_velikost`, title: "Velikost" } : null
  if (colorOpt) options.push({ ...colorOpt, product_id: id, values: p.colors.map((c) => ({ id: `optval_${id}_${c}`, value: COLORS[c], option_id: colorOpt.id })) })
  if (sizeOpt) options.push({ ...sizeOpt, product_id: id, values: p.sizes.map((s) => ({ id: `optval_${id}_${s}`, value: s, option_id: sizeOpt.id })) })

  const combos = []
  for (const c of colorOpt ? p.colors : [null]) {
    for (const s of sizeOpt ? p.sizes : [null]) combos.push([c, s])
  }

  const images = p.img ? [{ id: `img_${id}`, url: IMG(p.img), rank: 0, metadata: null }] : []
  const category = categoryById[p.k]

  const product = {
    id,
    title: p.title,
    subtitle: p.colors.length > 1 ? p.colors.map((c) => COLORS[c]).join(" · ") : COLORS[p.colors[0]],
    handle: p.handle,
    description: p.d,
    status: "published",
    is_giftcard: false,
    discountable: true,
    thumbnail: images[0]?.url ?? null,
    images,
    weight: 300,
    material: null,
    origin_country: "cz",
    collection_id: null,
    collection: null,
    type_id: null,
    type: null,
    tags: p.badge ? [{ id: `ptag_${index}`, value: p.badge }] : [],
    categories: [{ id: category.id, name: category.name, handle: category.handle, parent_category_id: null, metadata: {} }],
    options,
    metadata: { demo: true, dostupnost: p.avail, ...(p.badge ? { badge: p.badge } : {}) },
    created_at: created,
    updated_at: created,
    variants: [],
  }

  product.variants = combos.map(([c, s]) => {
    const vid = `variant_${id}_${c ?? "x"}_${s ?? "x"}`
    const values = []
    if (c) values.push({ id: `optval_${id}_${c}`, value: COLORS[c], option_id: colorOpt.id, option: { id: colorOpt.id, title: "Barva" } })
    if (s) values.push({ id: `optval_${id}_${s}`, value: s, option_id: sizeOpt.id, option: { id: sizeOpt.id, title: "Velikost" } })
    return {
      id: vid,
      title: [c && COLORS[c], s].filter(Boolean).join(" / ") || "Výchozí",
      sku: `FOM-${p.handle.toUpperCase()}-${(c ?? "x").toUpperCase()}-${s ?? "X"}`,
      product_id: id,
      // Skladem = sledovaný sklad s kusy; „na objednávku" = 0 ks s předobjednávkou.
      manage_inventory: true,
      allow_backorder: p.avail === "objednavka",
      inventory_quantity: p.avail === "objednavka" ? 0 : 25,
      variant_rank: 0,
      options: values,
      calculated_price: price(p.price),
      prices: [{ id: `price_${vid}`, amount: p.price, currency_code: CURRENCY }],
      metadata: {},
      created_at: created,
      updated_at: created,
    }
  })
  return product
})

/* Ukázkové recenze výrobků (Medusa) — jen v předváděcím režimu. */
const REVIEW_POOL = [
  { first_name: "Petra", last_name: "K.", rating: 5, title: "Syn ji nesundá", content: "Pevná, nepouští barvu ani po desátém praní. Velikost sedí." },
  { first_name: "Tomáš", last_name: "V.", rating: 5, title: "Vydrží trénink", content: "Nosím na venkovní tréninky, švy drží i po pádech do písku." },
  { first_name: "Jana", last_name: "M.", rating: 4, title: "Hezký potisk", content: "Logo je ostré a nepraská. Střih je trochu volnější, bral bych o číslo menší." },
]
const demoReviews = (product) =>
  REVIEW_POOL.slice(0, 2 + (product.handle.length % 2)).map((r, i) => ({
    id: `rev_demo_${product.handle}_${i}`,
    ...r,
    product_id: product.id,
    product: { id: product.id, title: product.title, handle: product.handle, thumbnail: product.thumbnail },
  }))

const variantIndex = new Map()
for (const product of PRODUCTS) for (const v of product.variants) variantIndex.set(v.id, { product, variant: v })

/* ── Košíky a objednávky v paměti ───────────────────────────────────────── */

const carts = new Map()
const orders = new Map()

const emptyAddress = null

function recalc(cart) {
  let itemTotal = 0
  for (const item of cart.items) {
    item.subtotal = item.unit_price * item.quantity
    item.total = item.subtotal
    item.original_total = item.subtotal
    item.item_total = item.subtotal
    item.item_subtotal = item.subtotal
    item.tax_total = 0
    item.discount_total = 0
    itemTotal += item.subtotal
  }
  const shipping = cart.shipping_methods.reduce((sum, m) => sum + m.amount, 0)
  Object.assign(cart, {
    item_total: itemTotal,
    item_subtotal: itemTotal,
    item_tax_total: 0,
    original_item_total: itemTotal,
    subtotal: itemTotal,
    shipping_total: shipping,
    shipping_subtotal: shipping,
    original_shipping_total: shipping,
    shipping_tax_total: 0,
    discount_total: 0,
    discount_tax_total: 0,
    gift_card_total: 0,
    tax_total: 0,
    original_total: itemTotal + shipping,
    total: itemTotal + shipping,
    updated_at: new Date().toISOString(),
  })
  return cart
}

function newCart(body = {}) {
  const now = new Date().toISOString()
  const cart = {
    id: `cart_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    region_id: REGION.id,
    region: REGION,
    currency_code: CURRENCY,
    email: body.email ?? null,
    customer_id: null,
    sales_channel_id: "sc_demo",
    items: [],
    shipping_methods: [],
    shipping_address: body.shipping_address ?? emptyAddress,
    billing_address: body.billing_address ?? emptyAddress,
    promotions: [],
    payment_collection: null,
    metadata: body.metadata ?? {},
    completed_at: null,
    created_at: now,
  }
  carts.set(cart.id, cart)
  for (const item of body.items ?? []) addItem(cart, item)
  return recalc(cart)
}

function addItem(cart, { variant_id, quantity = 1, metadata = {} }) {
  const hit = variantIndex.get(variant_id)
  if (!hit) throw httpError(400, "invalid_data", `Varianta ${variant_id} neexistuje.`)
  const existing = cart.items.find((i) => i.variant_id === variant_id && JSON.stringify(i.metadata ?? {}) === JSON.stringify(metadata ?? {}))
  if (existing) {
    existing.quantity += Number(quantity)
    return
  }
  const { product, variant } = hit
  cart.items.push({
    id: `cali_demo_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    cart_id: cart.id,
    title: product.title,
    subtitle: variant.title,
    thumbnail: product.thumbnail,
    quantity: Number(quantity),
    unit_price: variant.calculated_price.calculated_amount,
    compare_at_unit_price: null,
    is_tax_inclusive: true,
    is_discountable: true,
    requires_shipping: true,
    variant_id: variant.id,
    product_id: product.id,
    product_title: product.title,
    product_handle: product.handle,
    product_description: product.description,
    variant_title: variant.title,
    variant_sku: variant.sku,
    variant: { ...variant, product },
    product,
    metadata,
    adjustments: [],
    tax_lines: [],
    created_at: new Date().toISOString(),
  })
}

function completeCart(cart) {
  const now = new Date().toISOString()
  const displayId = 1000 + orders.size + 1
  const order = {
    ...structuredClone(cart),
    id: `order_demo_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    display_id: displayId,
    status: "pending",
    payment_status: "captured",
    fulfillment_status: "not_fulfilled",
    summary: { paid_total: cart.total, pending_difference: 0 },
    created_at: now,
    updated_at: now,
  }
  delete order.completed_at
  orders.set(order.id, order)
  cart.completed_at = now
  return order
}

/* ── HTTP ───────────────────────────────────────────────────────────────── */

const httpError = (status, type, message) => Object.assign(new Error(message), { status, type })

function send(res, status, body) {
  const json = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  })
  res.end(json)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return {}
  }
}

/** Hodnoty pole z dotazu: `id=a`, `id[]=a`, `id[0]=a`, `id=a,b`. */
function many(query, key) {
  const out = []
  for (const [k, v] of query) {
    if (k === key || k.startsWith(`${key}[`)) out.push(...v.split(","))
  }
  return out.filter(Boolean)
}

function listProducts(query) {
  let list = PRODUCTS.slice()
  const ids = many(query, "id")
  const handles = many(query, "handle")
  const cats = many(query, "category_id")
  const q = (query.get("q") || "").trim().toLowerCase()
  if (ids.length) list = list.filter((p) => ids.includes(p.id))
  if (handles.length) list = list.filter((p) => handles.includes(p.handle))
  if (cats.length) list = list.filter((p) => p.categories.some((c) => cats.includes(c.id)))
  if (many(query, "collection_id").length) list = []
  if (q) list = list.filter((p) => `${p.title} ${p.description} ${p.subtitle}`.toLowerCase().includes(q))

  const order = query.get("order") || ""
  const desc = order.startsWith("-")
  const field = order.replace(/^-/, "")
  if (field === "created_at") list.sort((a, b) => a.created_at.localeCompare(b.created_at) * (desc ? -1 : 1))
  if (field === "title") list.sort((a, b) => a.title.localeCompare(b.title, "cs") * (desc ? -1 : 1))
  if (field.includes("price")) {
    const p = (x) => x.variants[0].calculated_price.calculated_amount
    list.sort((a, b) => (p(a) - p(b)) * (desc ? -1 : 1))
  }

  const count = list.length
  const offset = Number(query.get("offset") || 0)
  const limit = Number(query.get("limit") || 50)
  return { products: list.slice(offset, offset + limit), count, offset, limit }
}

const categoryPayload = (c) => ({
  ...c,
  description: "",
  is_active: true,
  is_internal: false,
  parent_category_id: null,
  parent_category: null,
  category_children: [],
  metadata: {},
  products: PRODUCTS.filter((p) => p.categories.some((pc) => pc.id === c.id)).map((p) => ({ id: p.id, handle: p.handle, title: p.title, thumbnail: p.thumbnail })),
  created_at: NOW.toISOString(),
  updated_at: NOW.toISOString(),
})

const shippingOption = (s) => ({
  id: s.id,
  name: s.name,
  price_type: "flat",
  amount: s.amount,
  calculated_price: { calculated_amount: s.amount, is_calculated_price_tax_inclusive: true, currency_code: CURRENCY },
  prices: [{ amount: s.amount, currency_code: CURRENCY }],
  provider_id: "manual_manual",
  provider: { id: "manual_manual", is_enabled: true },
  data: {},
  type: { id: `sotype_${s.id}`, label: s.name, code: s.id.replace("so_", ""), description: "" },
  service_zone: { fulfillment_set: { type: s.id === "so_osobne" ? "pickup" : "shipping" } },
  insufficient_inventory: false,
  metadata: {},
})

function getCart(id) {
  const cart = carts.get(id)
  if (!cart) throw httpError(404, "not_found", `Cart id ${id} not found`)
  return cart
}

/* Aktivity: tvar jako `/store/activities/offer` Rust backendu; skupiny a ceny jako FoM 2026/27, tábory ukázkové. */
const ACT_PRICES = { 1: { term: 2000, year: 4000 }, 2: { term: 3700, year: 7400 } }
const ACT_PERIODS = [
  { key: "h1", label: "1. pololetí (září–leden)", from: "2026-09-01", to: "2027-01-31" },
  { key: "h2", label: "2. pololetí (únor–červen)", from: "2027-02-01", to: "2027-06-30" },
  { key: "year", label: "Celý rok 2026/27", from: "2026-09-01", to: "2027-06-30" },
]
const actGroup = (id, name, from, to, free) => ({
  id, name, age: "8–15 let", days: [2, 3], time: `${from}–${to}`, place: "Písek · ZŠ E. Beneše", venue: "ZŠ E. Beneše, Písek",
  price: "od 2 000 Kč", free, prices: ACT_PRICES, terms_version: "2026-09-01",
  slots: [
    { id: `${id}_st`, day: 2, from, to, free },
    { id: `${id}_ct`, day: 3, from, to, free },
  ],
})
const ACT_CAMPS = {
  acamp_stedronin: {
    id: "acamp_stedronin", name: "Parkour camp Štědronín 2027", kind: "pobytový", from: "2027-07-17", to: "2027-07-24",
    place: "Štědronín", address: "Tábořiště Štědronín-Plazy", age: "od 9 let", state: "open", price_amount: 7500, member_price: 7000,
    deposit: 1000, daily_time: null, free: 34, includes: "Ubytování v chatkách, strava 5× denně, parkour každý den s certifikovanými trenéry, hry a výlety.",
    required_docs: [{ key: "health", title: "Potvrzení o zdravotní způsobilosti", note: "od lékaře" }, { key: "integrity", title: "Prohlášení o bezinfekčnosti", note: "v den odjezdu" }],
    cancellation_tiers: [{ days_before: 30, fee_percent: 20 }, { days_before: 7, fee_percent: 50 }], tshirt_sizes: ["128", "140", "152", "164", "S", "M", "L"],
    terms_version: "2026-09-01", info_sections: [{ title: "Doprava", text: "Společný odjezd autobusem z Písku, nebo vlastní." }],
  },
  acamp_pisek: {
    id: "acamp_pisek", name: "Příměstský tábor Písek", kind: "příměstský", from: "2027-08-02", to: "2027-08-06",
    place: "Písek", address: "Hala FoM, Písek", age: "6–12 let", state: "open", price_amount: 3900, member_price: 3400,
    deposit: null, daily_time: "8:00–16:00", free: 0, includes: "Parkour dopoledne i odpoledne, oběd a svačiny, pitný režim.",
    required_docs: [{ key: "health", title: "Potvrzení o zdravotní způsobilosti", note: "od lékaře" }],
    cancellation_tiers: [{ days_before: 14, fee_percent: 30 }], tshirt_sizes: [], terms_version: "2026-09-01", info_sections: [],
  },
}
const actTerm = (c, short) => ({
  id: c.id, name: c.name, short, from: c.from, to: c.to, kind: c.kind, age: c.age, place: c.place,
  price: `${c.price_amount.toLocaleString("cs-CZ")} Kč`, price_amount: c.price_amount, deposit: c.deposit, state: c.state, free: c.free,
})
const ACT_OFFER = {
  krouzky: { groups: [actGroup("agrp_zac", "Začátečníci", "16:00", "17:00", 6), actGroup("agrp_pok", "Pokročilí", "17:00", "18:00", 3)] },
  tabory: {
    terms: [actTerm(ACT_CAMPS.acamp_stedronin, "T1"), actTerm(ACT_CAMPS.acamp_pisek, "T2")],
    months: [[2027, 7, "Červenec 2027"], [2027, 8, "Srpen 2027"]],
  },
}

async function route(req, res, url) {
  const { pathname: path, searchParams: query } = url
  const method = req.method
  let m

  if (method === "OPTIONS") return send(res, 204, {})
  if (path === "/health") return send(res, 200, { ok: true, demo: true })
  if (path === "/key-exchange") return send(res, 200, { publishableApiKey: "pk_demo" })

  // Přihlášení a účty: v ukázce nikdo přihlášený není.
  if (path.startsWith("/auth/")) return send(res, 401, { type: "unauthorized", message: "Přihlášení není v ukázce dostupné." })
  if (path.startsWith("/store/customers")) return send(res, 401, { type: "unauthorized", message: "Unauthorized" })

  if (path === "/store/regions") return send(res, 200, { regions: [REGION], count: 1, offset: 0, limit: 50 })
  if ((m = path.match(/^\/store\/regions\/([^/]+)$/))) {
    if (m[1] !== REGION.id) throw httpError(404, "not_found", "Region not found")
    return send(res, 200, { region: REGION })
  }

  if (path === "/store/products") return send(res, 200, listProducts(query))
  if ((m = path.match(/^\/store\/products\/([^/]+)$/))) {
    const product = PRODUCTS.find((p) => p.id === m[1] || p.handle === m[1])
    if (!product) throw httpError(404, "not_found", "Product not found")
    return send(res, 200, { product })
  }
  if ((m = path.match(/^\/store\/variants\/([^/]+)\/price$/))) {
    const hit = variantIndex.get(m[1])
    if (!hit) throw httpError(404, "not_found", "Variant not found")
    return send(res, 200, { calculated_price: hit.variant.calculated_price })
  }

  if (path === "/store/product-categories") {
    const handles = many(query, "handle")
    const ids = many(query, "id")
    let list = CATEGORIES.map(categoryPayload)
    if (handles.length) list = list.filter((c) => handles.includes(c.handle))
    if (ids.length) list = list.filter((c) => ids.includes(c.id))
    return send(res, 200, { product_categories: list, count: list.length, offset: 0, limit: 100 })
  }
  if ((m = path.match(/^\/store\/product-categories\/([^/]+)$/))) {
    const c = CATEGORIES.find((x) => x.id === m[1] || x.handle === m[1])
    if (!c) throw httpError(404, "not_found", "Category not found")
    return send(res, 200, { product_category: categoryPayload(c) })
  }
  if (path === "/store/collections") return send(res, 200, { collections: [], count: 0, offset: 0, limit: 100 })

  if (path === "/store/shop-status") {
    return send(res, 200, { open: true, closed: false, vacation: null, notice: null, notices: [], banner: null })
  }

  // Texty obchodu a právní údaje: prázdné = storefront použije zálohy z kódu
  // (stejné jako u čerstvého backendu), jen bez chybové hlášky.
  if (path === "/store/texty") return send(res, 200, { texty: {} })
  // Kontaktní formulář a newsletter: v ukázce se nic neodesílá, jen „přijato".
  if ((path === "/store/contact" || path === "/store/newsletter") && method === "POST") {
    await readBody(req)
    return send(res, 200, { ok: true, demo: true })
  }
  if (path === "/store/legal/facts") return send(res, 200, { facts: {}, updated_at: NOW.toISOString() })

  if (path === "/store/shipping-options") {
    return send(res, 200, { shipping_options: SHIPPING.map(shippingOption) })
  }
  if ((m = path.match(/^\/store\/shipping-options\/([^/]+)\/calculate$/))) {
    const s = SHIPPING.find((x) => x.id === m[1])
    if (!s) throw httpError(404, "not_found", "Shipping option not found")
    return send(res, 200, { shipping_option: shippingOption(s) })
  }
  if (path === "/store/payment-providers") {
    return send(res, 200, { payment_providers: [{ id: "pp_system_default", is_enabled: true }], count: 1, offset: 0, limit: 50 })
  }

  if ((m = path.match(/^\/store\/products\/([^/]+)\/reviews$/))) {
    const product = PRODUCTS.find((p) => p.id === m[1] || p.handle === m[1])
    const reviews = product ? demoReviews(product) : []
    const average = reviews.length ? reviews.reduce((s, r) => s + r.rating, 0) / reviews.length : 0
    return send(res, 200, { reviews, average_rating: average, count: reviews.length, offset: 0, limit: 10 })
  }

  /* Košík */
  if (path === "/store/carts" && method === "POST") return send(res, 200, { cart: newCart(await readBody(req)) })
  if ((m = path.match(/^\/store\/carts\/([^/]+)$/))) {
    const cart = getCart(m[1])
    if (method === "POST") {
      const body = await readBody(req)
      for (const key of ["email", "shipping_address", "billing_address"]) if (key in body) cart[key] = body[key]
      if (body.metadata) cart.metadata = { ...cart.metadata, ...body.metadata }
      if (body.region_id && body.region_id !== REGION.id) throw httpError(400, "invalid_data", "Region not found")
    }
    return send(res, 200, { cart: recalc(cart) })
  }
  if ((m = path.match(/^\/store\/carts\/([^/]+)\/line-items(?:-custom)?$/)) && method === "POST") {
    const cart = getCart(m[1])
    addItem(cart, await readBody(req))
    return send(res, 200, { cart: recalc(cart) })
  }
  if ((m = path.match(/^\/store\/carts\/([^/]+)\/line-items\/([^/]+)$/))) {
    const cart = getCart(m[1])
    const item = cart.items.find((i) => i.id === m[2])
    if (!item) throw httpError(404, "not_found", "Line item not found")
    if (method === "DELETE") {
      cart.items = cart.items.filter((i) => i.id !== item.id)
      return send(res, 200, { id: item.id, object: "line-item", deleted: true, parent: recalc(cart) })
    }
    const body = await readBody(req)
    if (Number(body.quantity) <= 0) cart.items = cart.items.filter((i) => i.id !== item.id)
    else item.quantity = Number(body.quantity)
    if (body.metadata) item.metadata = { ...item.metadata, ...body.metadata }
    return send(res, 200, { cart: recalc(cart) })
  }
  if ((m = path.match(/^\/store\/carts\/([^/]+)\/shipping-methods$/)) && method === "POST") {
    const cart = getCart(m[1])
    const { option_id } = await readBody(req)
    const s = SHIPPING.find((x) => x.id === option_id)
    if (!s) throw httpError(400, "invalid_data", "Shipping option not found")
    cart.shipping_methods = [{ id: `casm_${randomUUID().slice(0, 8)}`, shipping_option_id: s.id, name: s.name, amount: s.amount, total: s.amount, subtotal: s.amount, data: {}, is_tax_inclusive: true }]
    return send(res, 200, { cart: recalc(cart) })
  }
  if ((m = path.match(/^\/store\/carts\/([^/]+)\/payment-choice$/))) return send(res, 200, { ok: true })
  if ((m = path.match(/^\/store\/carts\/([^/]+)\/payment-status$/))) return send(res, 200, { state: "unknown" })
  if ((m = path.match(/^\/store\/carts\/([^/]+)\/promotions$/))) {
    return send(res, 400, { type: "invalid_data", message: "Slevové kódy nejsou v ukázce dostupné." })
  }
  if ((m = path.match(/^\/store\/carts\/([^/]+)\/complete$/)) && method === "POST") {
    const cart = getCart(m[1])
    if (!cart.items.length) throw httpError(400, "invalid_data", "Košík je prázdný.")
    const order = completeCart(recalc(cart))
    return send(res, 200, { type: "order", order })
  }

  /* Platba (systémový poskytovatel — nic se neplatí) */
  if (path === "/store/payment-collections" && method === "POST") {
    const { cart_id } = await readBody(req)
    const cart = getCart(cart_id)
    cart.payment_collection = {
      id: `pay_col_${randomUUID().slice(0, 8)}`,
      currency_code: CURRENCY,
      amount: cart.total,
      status: "not_paid",
      payment_sessions: [],
    }
    return send(res, 200, { payment_collection: cart.payment_collection })
  }
  if ((m = path.match(/^\/store\/payment-collections\/([^/]+)\/payment-sessions$/)) && method === "POST") {
    const body = await readBody(req)
    const cart = [...carts.values()].find((c) => c.payment_collection?.id === m[1])
    if (!cart) throw httpError(404, "not_found", "Payment collection not found")
    cart.payment_collection.payment_sessions = [
      { id: `payses_${randomUUID().slice(0, 8)}`, provider_id: body.provider_id || "pp_system_default", status: "pending", amount: cart.total, currency_code: CURRENCY, data: {} },
    ]
    return send(res, 200, { payment_collection: cart.payment_collection })
  }

  /* Objednávky */
  if ((m = path.match(/^\/store\/orders\/([^/]+)$/))) {
    const order = orders.get(m[1])
    if (!order) throw httpError(404, "not_found", "Order not found")
    return send(res, 200, { order })
  }

  /* Aktivity (kroužky, tábory) — ukázková nabídka pro průvodce přihláškou */
  if (path === "/store/activities/offer") return send(res, 200, ACT_OFFER)
  if ((m = path.match(/^\/store\/activities\/offer\/([^/]+)$/))) {
    const id = decodeURIComponent(m[1])
    const group = ACT_OFFER.krouzky.groups.find((g) => g.id === id)
    if (group) return send(res, 200, { ...group, periods: ACT_PERIODS, season: { code: "2026/27" } })
    const camp = ACT_CAMPS[id]
    if (camp) return send(res, 200, camp)
    throw httpError(404, "not_found", "Nabídka nenalezena")
  }
  if (path === "/store/activities/inquiries" && method === "POST") {
    await readBody(req)
    return send(res, 200, { inquiry: { id: `inq_${randomUUID().slice(0, 8)}`, no: `P-${Math.floor(1000 + Math.random() * 9000)}` } })
  }
  if (path.startsWith("/store/activities/")) throw httpError(401, "unauthorized", "Přihlas se prosím.")

  throw httpError(404, "not_found", `Ukázkový backend cestu ${method} ${path} nezná.`)
}

export function startMockBackend(port = 9100, { log = true } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
    try {
      await route(req, res, url)
    } catch (error) {
      const status = error.status || 500
      if (log && status >= 404) console.log(`[demo-backend] ${status} ${req.method} ${url.pathname}`)
      if (status === 500) console.error(error)
      send(res, status, { type: error.type || "unknown_error", message: error.message })
    }
  })
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)))
}

if (process.argv[1]?.endsWith("mock-backend.mjs")) {
  const port = Number(process.argv[2] || 9100)
  startMockBackend(port).then(() => console.log(`[demo-backend] http://127.0.0.1:${port}`))
}
