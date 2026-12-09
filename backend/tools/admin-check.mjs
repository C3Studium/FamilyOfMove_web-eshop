#!/usr/bin/env node
// Srovnání admin API: Medusa vs Rust. Přehraje všechna GET ze záznamu pokrytí
// (tools/admin-pokryti.json, z ENGINE_PROXY_LOG přes admin-coverage.mjs) a k tomu
// varianty filtrů / polí / stránkování / chyb u rout, které Rust umí. Stejný požadavek
// → stejný stav a stejné JSON tělo (pořadí klíčů nehraje roli, pořadí polí ano).
// Navíc přihlášení: token z Medusy platí v Rustu a naopak, session Rustu → Medusa (proxy).
//
//   node tools/admin-check.mjs [--a=http://localhost:9000] [--b=http://localhost:9306] [--only=regions] [--verbose]
//
// Jen čte. Výsledek: počty po oblastech (první článek za /admin), u rozdílů cesta v JSONu.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=") ?? d
const A = arg("a", "http://localhost:9000")
const B = arg("b", "http://localhost:9306")
const ONLY = arg("only", "")
const VERBOSE = process.argv.includes("--verbose")
const EMAIL = arg("email", "admin@localhost.test")
const PASSWORD = arg("password", "local-admin-123")

async function login(base) {
  const r = await fetch(`${base}/auth/user/emailpass`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  const b = await r.json().catch(() => ({}))
  if (!b.token) throw new Error(`přihlášení na ${base} selhalo: ${r.status} ${JSON.stringify(b)}`)
  return b.token
}

async function get(base, p, headers = {}) {
  const r = await fetch(`${base}${p}`, { headers })
  const text = await r.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text.slice(0, 200)
  }
  return { status: r.status, body, engine: r.headers.get("x-engine") ?? "", setCookie: r.headers.get("set-cookie") }
}

/** Rozdíly dvou JSONů: seznam cest (max 12). */
function diff(a, b, p = "$", out = []) {
  if (out.length >= 12) return out
  if (a === b) return out
  if (typeof a !== typeof b || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) {
    out.push(`${p}: ${short(a)} ≠ ${short(b)}`)
    return out
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) out.push(`${p}.length: ${a.length} ≠ ${b.length}`)
    // Miniatury v Objednávky+: položky se stejným created_at řadí Medusa podle plánu
    // dotazu (bez ORDER BY) — pořadí není definované ani mezi dvěma voláními Medusy.
    if (p.endsWith(".thumbnails")) {
      const sa = [...a].map(short).sort(), sb = [...b].map(short).sort()
      if (JSON.stringify(sa) !== JSON.stringify(sb)) out.push(`${p}: ${short(a)} ≠ ${short(b)} (bez pořadí)`)
      return out
    }
    for (let i = 0; i < Math.min(a.length, b.length); i++) diff(a[i], b[i], `${p}[${i}]`, out)
    return out
  }
  if (typeof a === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      // Čas kontroly (`new Date()` v odpovědi) se mezi dvěma voláními vždy liší.
      if (k === "checked_at" || (k === "od" && p === "$") || (["generated_at", "since"].includes(k) && p === "$")) continue
      if (k === "updated_at" && /^\$\.categories\[\d+\]$/.test(p)) continue
      if (!(k in a) && /^\$\.categories\[\d+\]$/.test(p) && !("name" in a)) continue
      if (!(k in a)) out.push(`${p}.${k}: chybí v Meduse (${short(b[k])})`)
      else if (!(k in b)) out.push(`${p}.${k}: chybí v Rustu (${short(a[k])})`)
      else diff(a[k], b[k], `${p}.${k}`, out)
      if (out.length >= 12) break
    }
    return out
  }
  out.push(`${p}: ${short(a)} ≠ ${short(b)}`)
  return out
}
const short = (v) => {
  const s = JSON.stringify(v)
  return s === undefined ? "undefined" : s.length > 80 ? s.slice(0, 77) + "…" : s
}

const area = (p) => p.split("?")[0].split("/")[2] ?? p

// ---------- požadavky ----------
// Záznamy procházek: část 1 (admin-pokryti.json) a část 2 (admin-pokryti-2.json, i se stavy objednávek).
const logged = ["admin-pokryti.json", "admin-pokryti-2.json"]
  .filter((f) => fs.existsSync(path.join(here, f)))
  .flatMap((f) => JSON.parse(fs.readFileSync(path.join(here, f), "utf8")))
const reqs = new Map()
for (const r of logged) if (r.method === "GET" && r.route.startsWith("/admin/")) reqs.set(r.path, { path: r.path, source: "záznam" })

// Varianty u rout, které Rust umí (seznam + detail prvního záznamu + chyby).
const LISTS = {
  "api-keys": "api_keys", "sales-channels": "sales_channels", regions: "regions", "stock-locations": "stock_locations",
  "product-tags": "product_tags", "product-types": "product_types", collections: "collections", "customer-groups": "customer_groups",
  customers: "customers", "inventory-items": "inventory_items", "return-reasons": "return_reasons", "tax-regions": "tax_regions",
  "tax-rates": "tax_rates", "shipping-profiles": "shipping_profiles", notifications: "notifications", "refund-reasons": "refund_reasons",
  currencies: "currencies", invites: "invites", reservations: "reservations", "price-preferences": "price_preferences",
  "workflows-executions": "workflow_executions", users: "users", stores: "stores", campaigns: "campaigns", promotions: "promotions",
  products: "products", "product-variants": "variants", "product-categories": "product_categories", "price-lists": "price_lists",
  orders: "orders", "draft-orders": "draft_orders", returns: "returns", claims: "claims", exchanges: "exchanges",
}
const VARIANTS = ["", "?limit=2&offset=1", "?order=-created_at&limit=5", "?order=created_at&limit=5", "?fields=id&limit=3", "?fields=+metadata,-created_at&limit=2", "?foo=1", "?limit=abc", "?q=a&limit=5", "?q=x%20y", "?id[]=nope&id[]=x", "?created_at[$gte]=2020-01-01&limit=3&fields=id", "?with_deleted=true&limit=3&fields=id,deleted_at"]

const tokenA = await login(A)
const tokenB = await login(B)
const H = { authorization: `Bearer ${tokenA}` }

for (const [route, key] of Object.entries(LISTS)) {
  for (const v of VARIANTS) reqs.set(`/admin/${route}${v}`, { path: `/admin/${route}${v}`, source: "varianta" })
  const first = await get(A, `/admin/${route}?limit=2`, H)
  const items = first.body?.[key] ?? []
  for (const it of items.slice(0, 2)) {
    const id = it.id ?? it.code
    if (!id) continue
    reqs.set(`/admin/${route}/${id}`, { path: `/admin/${route}/${id}`, source: "varianta" })
    reqs.set(`/admin/${route}/${id}?fields=id`, { path: `/admin/${route}/${id}?fields=id`, source: "varianta" })
  }
  reqs.set(`/admin/${route}/nope_X`, { path: `/admin/${route}/nope_X`, source: "varianta" })
}
reqs.set("/admin/users/me?fields=id,email", { path: "/admin/users/me?fields=id,email", source: "varianta" })
reqs.set("/admin/layouts/order.list/configuration", { path: "/admin/layouts/order.list/configuration", source: "varianta" })

// ---------- objednávky (admin díl 2) ----------
// Stavy objednávek: tools/admin-orders-fixtures.mjs (vrácení peněz, vratky, reklamace, výměna,
// rozpracovaná úprava, koncept) — založí se jednou přes API Medusy, pak se jen čtou.
const add = (p) => reqs.set(p, { path: p, source: "varianta" })
const ORDER_UI = "id%2Cstatus%2Ccreated_at%2Ccanceled_at%2Cemail%2Cdisplay_id%2Ccustom_display_id%2Ccurrency_code%2Cmetadata%2Ctotal%2Ccredit_line_total%2Citem_subtotal%2Citem_total%2Citem_tax_total%2Coriginal_item_tax_total%2Citem_discount_total%2Cshipping_subtotal%2Coriginal_total%2Coriginal_tax_total%2Csubtotal%2Cdiscount_total%2Cdiscount_subtotal%2Cshipping_total%2Cshipping_tax_total%2Coriginal_shipping_tax_total%2Cshipping_discount_total%2Ctax_total%2Crefundable_total%2Corder_change%2C%2Acustomer%2C%2Aitems%2C%2Aitems.variant%2C%2Aitems.variant.product%2C%2Aitems.variant.options%2C%2Bitems.variant.manage_inventory%2C%2Aitems.variant.inventory_items.inventory%2C%2Bitems.variant.inventory_items.required_quantity%2C%2Bsummary%2C%2Ashipping_address%2C%2Abilling_address%2C%2Asales_channel%2C%2Apromotions%2C%2Ashipping_methods%2C%2Acredit_lines%2C%2Afulfillments%2C%2Bfulfillments.shipping_option.service_zone.fulfillment_set.type%2C%2Afulfillments.items%2C%2Afulfillments.labels%2C%2Afulfillments.labels%2C%2Apayment_collections%2C%2Apayment_collections.payment_sessions%2C%2Apayment_collections.payments%2C%2Apayment_collections.payments.refunds%2C%2Apayment_collections.payments.refunds.refund_reason%2Cregion.automatic_taxes"
const LIST_UI = "fields=id%2Cstatus%2Ccreated_at%2Cemail%2Cdisplay_id%2Ccustom_display_id%2Cpayment_status%2Cfulfillment_status%2Ctotal%2Ccurrency_code%2C%2Acustomer%2C%2Asales_channel%2C%2Apayment_collections&limit=20&offset=0&order=-created_at"
const CHANGE_TYPES = "change_type%5B0%5D=edit&change_type%5B1%5D=claim&change_type%5B2%5D=exchange&change_type%5B3%5D=return&change_type%5B4%5D=transfer&change_type%5B5%5D=update_order"
{
  const { loadAdminFixtures } = await import("./admin-orders-fixtures.mjs")
  const fx = await loadAdminFixtures()
  const all = (await get(A, "/admin/orders?limit=200&fields=id,customer_id&order=-created_at", H)).body.orders ?? []
  for (const o of all) {
    add(`/admin/orders/${o.id}`)
    add(`/admin/orders/${o.id}?fields=${ORDER_UI}`)
    add(`/admin/orders/${o.id}?version=1&fields=created_at%2Ctotal%2Ccurrency_code`)
    add(`/admin/orders/${o.id}/preview`)
    add(`/admin/orders/${o.id}/changes?${CHANGE_TYPES}`)
  }
  for (const id of Object.values(fx.orders).filter(Boolean)) {
    add(`/admin/orders/${id}/changes`)
    add(`/admin/orders?id=${id}&fields=*items,*payment_collections,*fulfillments,+summary`)
    add(`/admin/returns?order_id=${id}&fields=%2Aitems%2C%2Aitems.reason`)
    add(`/admin/returns?order_id=${id}&fields=%2Breceived_at%2C%2Aitems`)
    add(`/admin/returns?status=requested&order_id=${id}&fields=%2Breceived_at`)
    add(`/admin/claims?order_id=${id}&fields=%2Aadditional_items`)
    add(`/admin/exchanges?order_id=${id}&fields=%2Aadditional_items`)
  }
  for (const c of [...new Set(all.map((o) => o.customer_id).filter(Boolean))].slice(0, 3))
    add(`/admin/orders?customer_id=${c}&fields=id%2Cstatus%2Cdisplay_id%2Ccreated_at%2Cemail%2Cfulfillment_status%2Cpayment_status%2Ctotal%2Ccurrency_code%2C%2Acustomer%2C%2Aitems%2C%2Asales_channel%2C%2Apayment_collections%2C%2Bshipping_address.country_code&limit=10&offset=0&order=-created_at`)
  add(`/admin/orders?${LIST_UI}`)
  add(`/admin/orders?${LIST_UI.replace("offset=0", "offset=20")}`)
  for (const q of ["", "8", "guest2", "Praha", "rs-admin2", "localhost%20rs", "nic-takoveho", "26"]) add(`/admin/orders?q=${q}&limit=3&fields=id%2Cdisplay_id%2Cemail`)
  for (const v of ["order=display_id&limit=4&fields=id,display_id", "status=canceled&fields=id,status", "status[]=pending&status[]=canceled&fields=id&limit=50",
    "fields=id,*items&limit=3", "fields=id,total,subtotal,shipping_total&limit=5", "fields=id,+summary,*shipping_methods&limit=3", "fields=*fulfillments,*payment_collections&limit=4",
    "fields=id,*customer,+shipping_address.country_code&limit=4", "created_at[$gte]=2026-12-05T02:00:00Z&fields=id", "sales_channel_id[]=x&fields=id", "region_id=x&fields=id",
    "fields=id,*items.variant,*items.variant.product&limit=2", "fields=id,*promotions&limit=30", "fields=id,*items.variant.options,*items.variant.inventory_items.inventory&limit=3"]) add(`/admin/orders?${v}`)
  add("/admin/orders/order_nope")
  add("/admin/returns?limit=2&order=-created_at")
  add("/admin/claims?fields=*claim_items")
  add("/admin/exchanges?fields=*additional_items.item")
  add("/admin/draft-orders?limit=20&offset=0&order=-created_at&fields=%2Bcustomer.%2A%2C%2Bsales_channel.%2A%2C%2Bemail%2C%2Bdisplay_id%2C%2Btotal%2C%2Bcurrency_code%2C%2Bshipping_total%2C%2Btax_total%2C%2Bdiscount_total%2C%2Bitems.%2A%2C%2Bitems.variant.%2A%2C%2Bitems.variant.product.%2A%2C%2Bitems.variant.product.shipping_profile.%2A%2C%2Bitems.variant.options.%2A%2C%2Bregion.%2A")
  if (fx.orders.draft) add(`/admin/draft-orders/${fx.orders.draft}`)
  for (const v of ["", "?limit=2&offset=1", "?status=schv%C3%A1leno", "?status=nic", "?fields=id,rating&order=-created_at", "?customer_id=x", "?foo=1"]) add(`/admin/reviews${v}`)
  for (const v of ["", "?q=ukazka", "?q=nic", "?order_id=nope", "?used_in_order_id=nope"]) add(`/admin/gift-vouchers${v}`)
  add("/admin/orders/order_nope/delay")
  add("/admin/return-requests/counts")
  add("/admin/merchant-settings")
}

// ---------- admin díl 4: Objednávky+, Produkty+, doprava, dokumenty ----------
{
  for (const v of ["", "?limit=5&offset=3", "?category=claims", "?category=refunds", "?category=cancelled&limit=5", "?stage=shipped", "?stage=nic&limit=3", "?limit=abc", "?limit=500"])
    add(`/admin/merchant-orders${v}`)
  add("/admin/merchant-orders/order_nope")
  const someOrders = (await get(A, "/admin/orders?limit=40&fields=id&order=-created_at", H)).body.orders ?? []
  for (const o of someOrders) {
    add(`/admin/merchant-orders/${o.id}`)
    add(`/admin/merchant-orders/${o.id}/product-links`)
  }
  const someProducts = (await get(A, "/admin/products?limit=12&fields=id&order=-updated_at", H)).body.products ?? []
  for (const p of someProducts) {
    add(`/admin/workbench/products/${p.id}`)
    add(`/admin/workbench/products/${p.id}/sale`)
    add(`/admin/workbench/products/${p.id}/vyprodej`)
  }
  add("/admin/workbench/products/prod_nope")
  add("/admin/workbench/products/prod_nope/vyprodej")
  add("/admin/workbench/vyprodeje")
  for (const v of ["", "?limit=2&offset=1", "?fields=id,*prices&limit=3", "?fields=id,name,*rules,*type", "?q=po", "?is_return=true"]) add(`/admin/shipping-options${v}`)
  add("/admin/dokumenty")
  add("/admin/workbench/materials")
  add("/admin/gift-vouchers/limits")
  for (const v of ["", "?limit=100", "?limit=2&offset=1"]) add(`/admin/made-to-order/products${v}`)
  for (const v of ["", "?limit=5&offset=10", "?status=failure&limit=3&offset=2", "?status=failure", "?limit=x", `?order_id=${someOrders[0]?.id ?? "x"}&status=all&limit=50`])
    add(`/admin/operations/emails${v}`)
}

// ---------- admin díl 5: seznamy a statistiky Produkty+/Objednávky/Zákazníci, moduly ----------
{
  for (const v of ["", "?limit=5&offset=3", "?q=hrn", "?q=%20", "?kind=zakazka", "?kind=balicek", "?kind=poskozene", "?archived=1", "?limit=abc", "?limit=-3", "?offset=-2&limit=4"])
    add(`/admin/workbench/products${v}`)
  for (const p of ["products/statistics", "inventory", "inventory/statistics", "product-sales", "orders/statistics", "customers/statistics", "discounts"]) add(`/admin/workbench/${p}`)
  for (const v of ["", "?limit=5&offset=2", "?stage=received", "?stage=shipped&limit=3", "?stage=dluzi", "?q=a", "?q=1", "?q=%2310", "?kind=goods", "?kind=commission", "?owing=true", "?production=new,in_production", "?kind=commission&production=new", "?stage=working&q=e"])
    add(`/admin/workbench/orders${v}`)
  for (const v of ["", "?limit=5&offset=1", "?q=a", "?skupina=registrovani", "?skupina=neregistrovani", "?owing=true", "?newsletter=true", "?repeat=true", "?q=%2B420"])
    add(`/admin/workbench/customers${v}`)
  const cust = (await get(A, "/admin/customers?limit=6&fields=id&order=-created_at", H)).body.customers ?? []
  for (const c of cust) {
    add(`/admin/workbench/customers/${c.id}`)
    add(`/admin/workbench/customers/${c.id}/emails`)
  }
  add("/admin/workbench/customers/cus_nope")
  add("/admin/workbench/customers/cus_nope/emails")
  // Zakázky a iDoklad: objednávky se zakázkou i bez ní, výrobky s profilem i bez.
  const mto = (await get(A, "/admin/workbench/orders?kind=commission&limit=10", H)).body.orders ?? []
  const plain = (await get(A, "/admin/orders?limit=8&fields=id&order=-created_at", H)).body.orders ?? []
  for (const o of [...mto, ...plain]) {
    add(`/admin/made-to-order/orders/${o.id}`)
    add(`/admin/idoklad/orders/${o.id}`)
  }
  add("/admin/made-to-order/orders/order_nope")
  add("/admin/idoklad/orders/order_nope")
  const mtoProducts = (await get(A, "/admin/made-to-order/products?limit=6", H)).body.products ?? []
  for (const p of mtoProducts) add(`/admin/made-to-order/products/${p.product_id}`)
  const anyProducts = (await get(A, "/admin/products?limit=3&fields=id", H)).body.products ?? []
  for (const p of anyProducts) add(`/admin/made-to-order/products/${p.id}`)
  add("/admin/made-to-order/products/prod_nope")
  // Kurzy, kontrola obchodu (newsletter je ve ValeCMS Studiu).
  for (const p of ["courses/terms", "courses/cancellation-requests", "courses/cancellation-requests?stav=vse", "courses/reservation-requests", "courses/reservation-requests?stav=vse", "courses/terms/ct_nope",
    "workbench/storefront-check", "texty",
    "operations/catalog-health", "operations/provoz", "operations/provoz?hodin=24", "operations/provoz?stav=chyba", "operations/provoz?druh=admin&limit=5", "operations/provoz?hodin=abc&limit=0", "operations/payments", "operations/payments?filter=problem&limit=50", "operations/payments?filter=authorized", "operations/payments?limit=5&offset=3", "operations/payments?limit=x", "operations/products?kind=standard&q=&limit=5000", "operations/products", "operations/products?kind=clearance", "operations/products?kind=made-to-order&q=hrn", "operations/products?kind=bundle&limit=2",
    "shipping-rates", "osirele-ucty", "bundled-products", "bundled-products?limit=15&offset=0", "bundled-products?limit=1&offset=1", "bundled-products?take=5", "bundled-products?limit=abc"]) add(`/admin/${p}`)
  const terms = (await get(A, "/admin/courses/terms", H)).body.terms ?? []
  for (const t of terms.slice(0, 6)) add(`/admin/courses/terms/${t.id}`)
  // Úrovně skladu položky, přání u výrobku.
  const items = (await get(A, "/admin/inventory-items?limit=4&fields=id", H)).body.inventory_items ?? []
  for (const it of items) {
    for (const v of ["", "?limit=20&offset=0&fields=%2Bstock_locations.id%2C%2Bstock_locations.name", "?fields=id,location_id", "?location_id=nope", "?q=x"]) add(`/admin/inventory-items/${it.id}/location-levels${v}`)
  }
  add("/admin/inventory-items/iitem_nope/location-levels")
  for (const p of (await get(A, "/admin/products?limit=5&fields=id&order=-updated_at", H)).body.products ?? []) add(`/admin/products/${p.id}/wishlist`)
  add("/admin/products/prod_nope/wishlist")
  // Skupiny zákazníka (`customers[id]=` z detailu zákazníka).
  for (const c of cust.slice(0, 3)) add(`/admin/customer-groups?limit=10&offset=0&fields=%2Bcustomers.id&customers%5Bid%5D=${c.id}`)
  const inGroup = (await get(A, "/admin/customer-groups?limit=5&fields=id,customers.id", H)).body.customer_groups?.flatMap((g) => g.customers ?? []) ?? []
  for (const c of inGroup.slice(0, 2)) {
    add(`/admin/customer-groups?limit=10&offset=0&fields=%2Bcustomers.id&customers%5Bid%5D=${c.id}`)
    add(`/admin/customer-groups?customers%5Bid%5D%5B0%5D=${c.id}&fields=id,name`)
  }
  add("/admin/customer-groups?customers%5Bemail%5D=x")
}

// ---------- admin díl 6: objednávky s víc platebními kolekcemi, položky, kolekce, zahraničí ----------
{
  // Objednávka s doplatkem po úpravě má 2+ kolekce (`createOrderPaymentCollectionWorkflow`) —
  // pořadí v odpovědi = pořadí řádků odkazu `order_payment_collection` (plán dotazu).
  // Když žádná taková není, založí se doplatek přes Medusu u poslední nezrušené objednávky.
  const withPc = async () => ((await get(A, "/admin/orders?limit=300&fields=id,status,payment_collections.id&order=-created_at", H)).body.orders ?? [])
  let all6 = await withPc()
  if (!all6.some((o) => (o.payment_collections ?? []).length >= 2)) {
    const target = all6.find((o) => o.status === "pending" && (o.payment_collections ?? []).length === 1)
    if (target) {
      for (const amount of [120, 35])
        await fetch(`${A}/admin/payment-collections`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ order_id: target.id, amount }) })
      all6 = await withPc()
    }
  }
  const multi = all6.filter((o) => (o.payment_collections ?? []).length >= 2).slice(0, 4)
  if (!multi.length) console.log("POZOR: žádná objednávka se 2+ platebními kolekcemi")
  for (const o of multi) {
    add(`/admin/orders/${o.id}`)
    add(`/admin/orders/${o.id}?fields=${ORDER_UI}`)
    add(`/admin/orders/${o.id}?fields=id,*payment_collections,*payment_collections.payments`)
    add(`/admin/orders?id=${o.id}&fields=id,*payment_collections`)
    add(`/admin/merchant-orders/${o.id}`)
  }
  add(`/admin/orders?fields=id,*payment_collections&limit=50&order=-created_at`)
  // Položky objednávky ve všech verzích (admin u změn objednávky).
  for (const o of all6.slice(0, 6)) {
    add(`/admin/orders/${o.id}/line-items`)
    add(`/admin/orders/${o.id}/line-items?fields=%2Bquantity`)
  }
  // Kolekce a sezónní výběry, doprava do zahraničí (bez kurzu ČNB jen koruny).
  for (const p of ["merchant-catalog/collections", "merchant-catalog/collections?limit=3&offset=2", "merchant-catalog/seasonal-selections", "international-shipping", "international-shipping?kg=1,5", "international-shipping?zeme=sk&kg=2", "international-shipping/cenik"])
    add(`/admin/${p}`)
}

// ---------- admin díl 7: Přehled, stromy kategorií, zakázky, poskytovatelé dopravy ----------
{
  for (const p of ["operations/summary", "operations/summary?next_up_sort=oldest&next_up_only=all", "operations/summary?next_up_sort=newest&next_up_only=commissions",
    "operations/summary?next_up_only=received", "operations/summary?next_up_only=shipping&next_up_sort=newest", "operations/summary?next_up_sort=x&next_up_only=y",
    "operations/statistics", "operations/statistics?period=7d", "operations/statistics?period=30d", "operations/statistics?period=3m", "operations/statistics?period=6m",
    "operations/statistics?period=1y", "operations/statistics?period=all", "operations/statistics?period=nic", "operations/discounts",
    "translations/settings", "translations/settings?is_active=true", "fulfillment-providers", "fulfillment-providers?is_enabled=true",
    "fulfillment-providers?limit=1&offset=1&fields=id", "made-to-order/shipping-options", "made-to-order/shipping-options?currency_code=EUR",
    "merchant-catalog/categories", "merchant-catalog/categories?limit=200", "merchant-catalog/categories?limit=5&offset=3"])
    add(`/admin/${p}`)
  const sloc = (await get(A, "/admin/stock-locations?limit=1&fields=id", H)).body.stock_locations?.[0]?.id
  if (sloc) add(`/admin/fulfillment-providers?stock_location_id=${sloc}&fields=id&is_enabled=true`)
  const cats = (await get(A, "/admin/product-categories?limit=100&fields=id,parent_category_id", H)).body.product_categories ?? []
  for (const c of cats.filter((c) => c.parent_category_id).slice(0, 3)) add(`/admin/product-categories/${c.id}?include_ancestors_tree=true&fields=id%2Cname%2C%2Aparent_category`)
  for (const c of cats.filter((c) => !c.parent_category_id).slice(0, 4)) {
    add(`/admin/product-categories/${c.id}?include_descendants_tree=true&fields=id%2Cname%2Ccategory_children`)
    add(`/admin/product-categories/${c.id}?include_ancestors_tree=true&fields=id%2Cname%2C%2Aparent_category`)
  }
  for (const v of ["include_descendants_tree=true&parent_category_id=null&fields=id%2Cname%2Ccategory_children%2Chandle%2Cis_internal%2Cis_active&limit=20&offset=0",
    "fields=id%2Cname%2Cparent_category_id%2Crank%2C%2Acategory_children&parent_category_id=null&include_descendants_tree=true&limit=9999",
    "include_descendants_tree=true&parent_category_id=null&fields=id%2Cname%2Ccategory_children&limit=3&offset=2",
    "include_descendants_tree=true&parent_category_id=null&fields=id%2Ccategory_children&is_active=true",
    "include_ancestors_tree=true&parent_category_id=null&fields=id%2Cname%2C%2Aparent_category",
    "include_descendants_tree=true&fields=id%2Cname%2Ccategory_children&limit=50",
    // Seznam bez `parent_category_id=null` (rs/feat-admin): fyzické pořadí řádků, řazení
    // podle `rank` jen když je mezi poli; stránkování nad fyzickým pořadím.
    "include_descendants_tree=true&fields=id%2Cname%2Crank%2Ccategory_children&limit=50",
    "include_descendants_tree=true&fields=id%2Crank%2Ccategory_children&limit=5&offset=3",
    "include_descendants_tree=true&fields=id%2Cname%2Ccategory_children&limit=5",
    "include_ancestors_tree=true&fields=id%2Cname%2C%2Aparent_category&limit=50",
    "include_ancestors_tree=true&fields=id%2Crank%2C%2Aparent_category&limit=50",
    "include_descendants_tree=true&is_active=true&fields=id%2Cname%2Ccategory_children",
    "include_descendants_tree=true"])
    add(`/admin/product-categories?${v}`)
  // Deník výroby: objednávky se zakázkou (i s filtrem zakázky).
  const mto = (await get(A, "/admin/workbench/orders?kind=commission&limit=5", H)).body.orders ?? []
  for (const o of mto.slice(0, 4)) {
    const id = o.id ?? o.order_id
    add(`/admin/made-to-order/orders/${id}/notes`)
    add(`/admin/made-to-order/orders/${id}/notes?production_order_id=nic`)
  }
}

// ---------- srovnání ----------
const areas = {}
const failures = []
let n = 0
for (const r of reqs.values()) {
  if (ONLY && !r.path.includes(ONLY)) continue
  n++
  const [a, b] = [await get(A, r.path, H), await get(B, r.path, H)]
  const ar = (areas[area(r.path)] ??= { total: 0, rust: 0, rustOk: 0, proxied: 0, ok: 0 })
  ar.total++
  const d = a.status !== b.status ? [`stav ${a.status} ≠ ${b.status}`] : diff(a.body, b.body)
  const ok = d.length === 0
  if (b.engine === "rust") {
    ar.rust++
    if (ok) ar.rustOk++
  } else ar.proxied++
  if (ok) ar.ok++
  else failures.push({ path: r.path, engine: b.engine, d })
}

// ---------- přihlášení a tokeny ----------
const auth = []
const check = (name, cond, info = "") => auth.push({ name, ok: !!cond, info })
{
  const meA = await get(A, "/admin/users/me", { authorization: `Bearer ${tokenB}` })
  check("token z Rustu platí v Meduse (/admin/users/me)", meA.status === 200 && meA.body?.user?.email === EMAIL, meA.status)
  const meB = await get(B, "/admin/users/me", { authorization: `Bearer ${tokenA}` })
  check("token z Medusy platí v Rustu", meB.status === 200 && meB.engine === "rust" && meB.body?.user?.email === EMAIL, `${meB.status} ${meB.engine}`)
  const pa = JSON.parse(Buffer.from(tokenA.split(".")[1], "base64url"))
  const pb = JSON.parse(Buffer.from(tokenB.split(".")[1], "base64url"))
  const strip = ({ iat, exp, ...x }) => x
  check("obsah tokenu stejný (bez iat/exp)", JSON.stringify(strip(pa)) === JSON.stringify(strip(pb)), JSON.stringify(strip(pb)))
  check("platnost tokenu stejná (exp - iat)", pa.exp - pa.iat === pb.exp - pb.iat, `${pa.exp - pa.iat} / ${pb.exp - pb.iat}`)
  for (const base of [A, B]) {
    const bad = await fetch(`${base}/auth/user/emailpass`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: "spatne" }) })
    check(`špatné heslo ${base}`, bad.status === 401, bad.status)
  }
  const unA = await get(A, "/admin/regions")
  const unB = await get(B, "/admin/regions")
  check("bez přihlášení 401 jako Medusa", unA.status === unB.status && JSON.stringify(unA.body) === JSON.stringify(unB.body), `${unA.status}/${unB.status}`)
  const skA = await get(A, "/admin/regions", { authorization: "Bearer sk_123" })
  const skB = await get(B, "/admin/regions", { authorization: "Bearer sk_123" })
  check("tajný klíč jako Bearer → stejná rada", skA.status === skB.status && JSON.stringify(skA.body) === JSON.stringify(skB.body), `${skA.status}/${skB.status}`)
  // Admin UI se po přihlášení ptá na druhé faktory a přihlášení přes Medusa Cloud.
  for (const [p, name, hdr] of [
    ["/auth/mfa/factors", "token z Medusy", H],
    ["/auth/mfa/factors", "token z Rustu", { authorization: `Bearer ${tokenB}` }],
    ["/auth/mfa/factors", "bez přihlášení", {}],
    ["/cloud/auth", "bez přihlášení", {}],
    ["/cloud/auth", "token z Medusy", H],
  ]) {
    const [a, b] = [await get(A, p, hdr), await get(B, p, hdr)]
    check(`${p} (${name})`, a.status === b.status && diff(a.body, b.body).length === 0 && (b.engine === "rust" || a.status === 401), `${a.status}/${b.status} ${b.engine}`)
  }
  const custTok = await get(B, "/admin/regions", { authorization: `Bearer ${tokenB.split(".")[0]}.x.y` })
  check("poškozený token 401", custTok.status === 401, custTok.status)
  // Session Rustu (POST /auth/session) → čtení v Rustu i přeposlané zápisové/neznámé routy v Meduse.
  const s = await fetch(`${B}/auth/session`, { method: "POST", headers: { authorization: `Bearer ${tokenB}` } })
  const cookie = (s.headers.get("set-cookie") ?? "").split(";")[0]
  const viaSession = await get(B, "/admin/users/me", { cookie })
  check("session Rustu: /admin/users/me", viaSession.status === 200 && viaSession.engine === "rust", `${viaSession.status} ${viaSession.engine}`)
  const proxied = await get(B, "/admin/workbench/orders?limit=1", { cookie })
  check("session Rustu: přeposlaná routa projde v Meduse (Bearer z session)", proxied.status === 200, `${proxied.status} ${proxied.engine}`)
  const mfaSession = await get(B, "/auth/mfa/factors", { cookie })
  check("session Rustu: /auth/mfa/factors", mfaSession.status === 200 && mfaSession.engine === "rust" && JSON.stringify(mfaSession.body) === '{"mfa_factors":[]}', `${mfaSession.status} ${mfaSession.engine}`)
  await fetch(`${B}/auth/session`, { method: "DELETE", headers: { cookie } })
  const after = await get(B, "/admin/users/me", { cookie })
  check("po odhlášení session 401", after.status === 401, after.status)
}

// ---------- tajný API klíč (Basic sk_…) ----------
// Klíč založí Medusa (token se ukáže jen jednou), po zkoušce se zruší a smaže.
{
  const created = await fetch(`${A}/admin/api-keys`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ title: `rs-admin2 zkouška ${Date.now()}`, type: "secret" }) }).then((r) => r.json())
  const key = created.api_key
  if (key?.token) {
    const basic = (t) => ({ authorization: `Basic ${t}` })
    for (const [name, hdr] of [
      ["Basic sk_…", basic(key.token)],
      ["Basic base64(sk_…:)", basic(Buffer.from(`${key.token}:`).toString("base64"))],
      ["Basic špatný klíč", basic(key.token.slice(0, -2) + "xx")],
    ]) {
      for (const p of ["/admin/regions?fields=id&limit=2", "/admin/users/me", "/admin/orders?limit=2&fields=id"]) {
        const [a, b] = [await get(A, p, hdr), await get(B, p, hdr)]
        check(`${name} ${p}`, a.status === b.status && diff(a.body, b.body).length === 0 && (b.engine === "rust" || a.status === 401), `${a.status}/${b.status} ${b.engine}`)
      }
    }
    await fetch(`${A}/admin/api-keys/${key.id}/revoke`, { method: "POST", headers: { ...H, "content-type": "application/json" }, body: "{}" })
    const revoked = [await get(A, "/admin/regions?fields=id", basic(key.token)), await get(B, "/admin/regions?fields=id", basic(key.token))]
    check("zrušený klíč 401", revoked[0].status === 401 && revoked[1].status === 401, `${revoked[0].status}/${revoked[1].status}`)
    await fetch(`${A}/admin/api-keys/${key.id}`, { method: "DELETE", headers: H })
  } else check("založení tajného klíče v Meduse", false, JSON.stringify(created).slice(0, 120))
}

// ---------- výpis ----------
const rows = Object.entries(areas).sort((a, b) => b[1].total - a[1].total)
console.log("oblast".padEnd(26), "požad.", "Rust", "Rust=Medusa", "přeposláno", "shoda celkem")
let T = { total: 0, rust: 0, rustOk: 0, proxied: 0, ok: 0 }
for (const [k, v] of rows) {
  console.log(k.padEnd(26), String(v.total).padStart(6), String(v.rust).padStart(4), String(v.rustOk).padStart(11), String(v.proxied).padStart(10), String(v.ok).padStart(12))
  for (const f of Object.keys(T)) T[f] += v[f]
}
console.log("CELKEM".padEnd(26), String(T.total).padStart(6), String(T.rust).padStart(4), String(T.rustOk).padStart(11), String(T.proxied).padStart(10), String(T.ok).padStart(12))
console.log(`\nPřihlášení: ${auth.filter((a) => a.ok).length}/${auth.length}`)
for (const a of auth) if (!a.ok || VERBOSE) console.log(`  ${a.ok ? "OK " : "CHYBA"} ${a.name} (${a.info})`)
if (failures.length) {
  console.log(`\nRozdíly (${failures.length}):`)
  for (const f of failures.slice(0, VERBOSE ? 1000 : 40)) {
    console.log(`- [${f.engine}] ${decodeURIComponent(f.path).slice(0, 160)}`)
    for (const d of f.d.slice(0, VERBOSE ? 12 : 4)) console.log(`    ${d}`)
  }
}
const allOk = T.rustOk === T.rust && auth.every((a) => a.ok)
console.log(`\n${n} požadavků; Rust odpověděl na ${T.rust}, shodně ${T.rustOk}; ${allOk ? "VŠE SEDÍ" : "NESEDÍ"}`)
process.exit(allOk ? 0 : 1)
