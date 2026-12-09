// Scénáře pro `admin-write-check.mjs` — nativní vratky, reklamace a výměny Medusy
// (`/admin/returns|claims|exchanges/**`, díl „returns“).
//
// Přípravky (objednávka odeslaná přes Store API + expedice a odeslání v adminu, rozpracované
// vratky) jdou přes Medusu; akce pak jednou Meduse (A), jednou Rustu (B). Každý krok
// rozpracované změny vrací `order_preview` (náhled akcí nad objednávkou) — srovnává se celý.
//
// Možnost dopravy pro vratky (`is_return`) obchod nemá — přípravek si ji jednou založí
// (`rs-returns vratka`, poskytovatel osobního odběru) a nechá ji v kopii DB.

import { SO, PP } from "./admin-write-scenarios-fulfil.mjs"

const V1 = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"
const V2 = "variant_01M915GZTP0Y01GFDBSARQKDGG"

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

let ordersLib
async function placeOrder({ prefix }, { shipping = SO.address, provider = PP.dobirka, lines = [{ variant_id: V1, quantity: 2 }, { variant_id: V2, quantity: 1 }] } = {}) {
  ordersLib ??= await import("./orders-fixtures.mjs")
  const admin = await ordersLib.adminToken()
  const store = ordersLib.client(await ordersLib.publishableKey(admin))
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  return ordersLib.placeOrder(store, { email: `${prefix}@objednavka.test`, region, lines, shipping, provider })
}

let location
export async function LOCATION(api) {
  location ??= ok(await api("GET", "/admin/stock-locations?limit=1&fields=id"), "locs").stock_locations[0].id
  return location
}

/** Objednávka (dobírka, V1 ×2 + V2 ×1), položky seřazené podle varianty: `items[0]` = V2 ×1, `items[1]` = V1 ×2. */
export async function placed(a, opts) {
  const id = await placeOrder(a, opts)
  const o = ok(await a.api("GET", `/admin/orders/${id}?fields=id,*items`), "order").order
  return { order: id, items: o.items.filter((i) => i.variant_id).sort((x, y) => x.variant_id.localeCompare(y.variant_id)).map((i) => ({ id: i.id, quantity: i.quantity })) }
}

async function waitVersion(a, order, version) {
  for (let i = 0; i < 60; i++) {
    const { rows } = await a.db.query(`select version from "order" where id = $1`, [order])
    if (rows[0]?.version >= version) return
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`objednávka ${order} nedošla k verzi ${version}`)
}

/** Vyexpedovaná (a volitelně odeslaná) objednávka. */
export async function shipped(a, { ship = true, ...opts } = {}) {
  const fx = await placed(a, opts)
  ok(await a.api("POST", `/admin/orders/${fx.order}/fulfillments`, { items: fx.items, location_id: await LOCATION(a.api), no_notification: false }), "fulfillment")
  if (ship) {
    const o = ok(await a.api("GET", `/admin/orders/${fx.order}?fields=id,*fulfillments`), "order").order
    const f = o.fulfillments.find((x) => !x.canceled_at)?.id
    ok(await a.api("POST", `/admin/orders/${fx.order}/fulfillments/${f}/shipments`, { items: fx.items }), "shipment")
    // Odběratel `shipment.created` vyskladní a odešle balné a doběrečné (další dvě verze
    // objednávky) — vratka založená dřív by měla starší `order_version`.
    await waitVersion(a, fx.order, 5)
  }
  return fx
}

/** Možnost dopravy pro vratky (jednou do kopie DB; obě strany sdílí tutéž). */
let returnOption
export async function RETURN_OPTION(a) {
  if (returnOption) return returnOption
  const name = "rs-returns vratka"
  const found = ok(await a.api("GET", `/admin/shipping-options?fields=id,name&limit=200`), "opts").shipping_options.find((o) => o.name === name)
  if (found) return (returnOption = found.id)
  const base = ok(await a.api("GET", `/admin/shipping-options/${SO.pickup}?fields=id,service_zone_id,shipping_profile_id`), "opt").shipping_option
  const created = ok(
    await a.api("POST", "/admin/shipping-options", {
      name,
      service_zone_id: base.service_zone_id,
      shipping_profile_id: base.shipping_profile_id,
      provider_id: "pickup_osobni-odber",
      price_type: "flat",
      type: { label: "Vratka", description: "Vratka (rs-returns)", code: "rs-return" },
      prices: [{ currency_code: "czk", amount: 89 }],
      rules: [
        { attribute: "is_return", operator: "eq", value: "true" },
        { attribute: "enabled_in_store", operator: "eq", value: "true" },
      ],
      data: { id: "pickup" },
    }),
    "return option",
  ).shipping_option
  return (returnOption = created.id)
}

/** Rozpracovaná vratka (`POST /admin/returns`). */
export async function begun(a, opts = {}) {
  const fx = await shipped(a, opts)
  const r = ok(await a.api("POST", "/admin/returns", { order_id: fx.order, location_id: await LOCATION(a.api) }), "return").return
  return { ...fx, ret: r.id }
}

/** Akce změny s daným typem (poslední). */
async function actionOf(a, fx, type, item = null) {
  const { rows } = await a.db.query(
    `select a.id from order_change_action a join order_change c on c.id = a.order_change_id
      where c.order_id = $1 and c.status in ('pending', 'requested') and a.action = $2 and a.deleted_at is null
        and ($3::text is null or a.details->>'reference_id' = $3) order by a.created_at desc limit 1`,
    [fx.order, type, item],
  )
  return rows[0]?.id
}

/** Vratka s vyžádanými položkami (V1 ×1, V2 ×1). */
export async function withItems(a, opts = {}) {
  const fx = await begun(a, opts)
  ok(await a.api("POST", `/admin/returns/${fx.ret}/request-items`, { items: [{ id: fx.items[0].id, quantity: 1 }, { id: fx.items[1].id, quantity: 1 }] }), "request-items")
  return { ...fx, action: await actionOf(a, fx, "RETURN_ITEM", fx.items[1].id) }
}

/** Vratka potvrzená (`request`) — čeká na přijetí. */
export async function requested(a, opts = {}) {
  const fx = await withItems(a, opts)
  ok(await a.api("POST", `/admin/returns/${fx.ret}/request`, {}), "request")
  return fx
}

/** Přijímání zahájené (`receive`). */
export async function receiving(a, opts = {}) {
  const fx = await requested(a, opts)
  ok(await a.api("POST", `/admin/returns/${fx.ret}/receive`, {}), "receive")
  return fx
}

export const common = {
  area: "returns",
  fixtureSettle: 5000,
  scrub: [/#[0-9]+/g, /\b20\d{6}\b/g, /token=[0-9a-f]{32}/g, /-[0-9A-HJKMNP-TV-Z]{26}\.pdf/g, /Kdy: \d{1,2}\. \d{1,2}\. \d{4} \d{1,2}:\d{2}/g],
  ignoreKeys: ["display_id", "ordering", "confirmation_pdf_sha256", "confirmation_pdf_key", "confirmation_pdf_url", "confirmation_pdf_at", "external_id"],
  deltaTables: ["inventory_level"],
  ignoreIds: ["order_change_action"],
  sortArrays: ["items", "actions", "shipping_methods", "transactions", "credit_lines"],
}

const R = (api, fx, p, body = {}, method = "POST") => api(method, `/admin/returns/${fx.ret}${p}`, body)

export const returnScenarios = [
  // ── založení a úpravy ──────────────────────────────────────────────────────────
  { ...common, name: "vratka: založit", fixture: (a) => shipped(a), action: async ({ api, fx }) => api("POST", "/admin/returns", { order_id: fx.order, location_id: await LOCATION(api), description: "Vratka", internal_note: "pozn." }) },
  { ...common, name: "vratka: založit bez skladu", fixture: (a) => shipped(a), action: ({ api, fx }) => api("POST", "/admin/returns", { order_id: fx.order }) },
  { ...common, name: "vratka: založit u zrušené objednávky (400)", fixture: async (a) => { const fx = await placed(a); ok(await a.api("POST", `/admin/orders/${fx.order}/cancel`, {}), "cancel"); return fx }, action: ({ api, fx }) => api("POST", "/admin/returns", { order_id: fx.order }) },
  { ...common, name: "vratka: založit podruhé (už rozpracovaná změna)", fixture: (a) => begun(a), action: ({ api, fx }) => api("POST", "/admin/returns", { order_id: fx.order }) },
  { ...common, name: "vratka: upravit (sklad, metadata)", fixture: (a) => begun(a), action: async ({ api, fx }) => R(api, fx, "", { location_id: await LOCATION(api), no_notification: true, metadata: { a: 1 } }) },
  // ── položky ───────────────────────────────────────────────────────────────────
  { ...common, name: "vratka: vyžádat položky", fixture: (a) => begun(a), action: ({ api, fx }) => R(api, fx, "/request-items", { items: [{ id: fx.items[1].id, quantity: 2, internal_note: "rozbité" }, { id: fx.items[0].id, quantity: 1 }] }) },
  { ...common, name: "vratka: vyžádat víc, než se vyexpedovalo (400)", fixture: (a) => begun(a), action: ({ api, fx }) => R(api, fx, "/request-items", { items: [{ id: fx.items[1].id, quantity: 3 }] }) },
  { ...common, name: "vratka: vyžádat u nevyexpedované (400)", fixture: async (a) => { const fx = await placed(a); return { ...fx, ret: ok(await a.api("POST", "/admin/returns", { order_id: fx.order }), "ret").return.id } }, action: ({ api, fx }) => R(api, fx, "/request-items", { items: [{ id: fx.items[0].id, quantity: 1 }] }) },
  { ...common, name: "vratka: změnit počet u položky", fixture: (a) => withItems(a), action: ({ api, fx }) => api("POST", `/admin/returns/${fx.ret}/request-items/${fx.action}`, { quantity: 2, internal_note: "dva" }) },
  { ...common, name: "vratka: změnit počet nad vyexpedované (400)", fixture: (a) => withItems(a), action: ({ api, fx }) => api("POST", `/admin/returns/${fx.ret}/request-items/${fx.action}`, { quantity: 5 }) },
  { ...common, name: "vratka: odebrat položku", fixture: (a) => withItems(a), action: ({ api, fx }) => api("DELETE", `/admin/returns/${fx.ret}/request-items/${fx.action}`) },
  // ── doprava vratky ────────────────────────────────────────────────────────────
  // Možnost vratky založí až první přípravek, který ji chce: u A je pak nový řádek přípravku
  // (`<F:shipping_option#…>`), u B už starý — v obou stranách proto tentýž zástupce.
  { ...common, name: "vratka: doprava", fixture: async (a) => ({ ...(await withItems(a)), option: await RETURN_OPTION(a) }), extraIds: ({ fx }) => ({ vratka: fx.option }), action: ({ api, fx }) => R(api, fx, "/shipping-method", { shipping_option_id: fx.option }) },
  { ...common, name: "vratka: doprava s vlastní cenou", fixture: async (a) => ({ ...(await withItems(a)), option: await RETURN_OPTION(a) }), extraIds: ({ fx }) => ({ vratka: fx.option }), action: ({ api, fx }) => R(api, fx, "/shipping-method", { shipping_option_id: fx.option, custom_amount: 50, internal_note: "levněji" }) },
  {
    ...common,
    name: "vratka: doprava změnit a odebrat",
    fixture: async (a) => {
      const fx = await withItems(a)
      ok(await R(a.api, fx, "/shipping-method", { shipping_option_id: await RETURN_OPTION(a) }), "ship")
      return { ...fx, ship: await actionOf(a, fx, "SHIPPING_ADD") }
    },
    action: async ({ api, fx }) => [await api("POST", `/admin/returns/${fx.ret}/shipping-method/${fx.ship}`, { custom_amount: 10 }), await api("DELETE", `/admin/returns/${fx.ret}/shipping-method/${fx.ship}`)],
  },
  // ── potvrzení a zrušení žádosti ────────────────────────────────────────────────
  { ...common, name: "vratka: potvrdit žádost", fixture: (a) => withItems(a), action: ({ api, fx }) => R(api, fx, "/request", {}) },
  {
    ...common,
    name: "vratka: potvrdit s dopravou (vratná expedice)",
    fixture: async (a) => {
      const fx = await withItems(a)
      ok(await R(a.api, fx, "/shipping-method", { shipping_option_id: await RETURN_OPTION(a) }), "ship")
      return fx
    },
    action: ({ api, fx }) => R(api, fx, "/request", {}),
  },
  { ...common, name: "náhled objednávky s rozpracovanou vratkou", fixture: async (a) => {
      const fx = await withItems(a)
      ok(await R(a.api, fx, "/shipping-method", { shipping_option_id: await RETURN_OPTION(a), custom_amount: 40 }), "ship")
      return fx
    }, action: ({ api, fx }) => api("GET", `/admin/orders/${fx.order}/preview`) },
  { ...common, name: "vratka: potvrdit bez položek (400)", fixture: (a) => begun(a), action: ({ api, fx }) => R(api, fx, "/request", {}) },
  { ...common, name: "vratka: zrušit rozpracovanou žádost", fixture: (a) => withItems(a), action: ({ api, fx }) => R(api, fx, "/request", undefined, "DELETE") },
  // ── přijetí ────────────────────────────────────────────────────────────────────
  { ...common, name: "vratka: zahájit přijetí", fixture: (a) => requested(a), action: ({ api, fx }) => R(api, fx, "/receive", { description: "Přišlo", internal_note: "ok" }) },
  { ...common, name: "vratka: přijmout položky", fixture: (a) => receiving(a), action: ({ api, fx }) => R(api, fx, "/receive-items", { items: [{ id: fx.items[0].id, quantity: 1 }] }) },
  { ...common, name: "vratka: poškozené (dismiss)", fixture: (a) => receiving(a), action: ({ api, fx }) => R(api, fx, "/dismiss-items", { items: [{ id: fx.items[1].id, quantity: 1, internal_note: "střepy" }] }) },
  { ...common, name: "vratka: přijmout víc, než se čeká (400)", fixture: (a) => receiving(a), action: ({ api, fx }) => R(api, fx, "/receive-items", { items: [{ id: fx.items[1].id, quantity: 2 }] }) },
  {
    ...common,
    name: "vratka: přijetí změnit a odebrat",
    fixture: async (a) => {
      const fx = await receiving(a)
      ok(await R(a.api, fx, "/receive-items", { items: [{ id: fx.items[0].id, quantity: 1 }] }), "recv")
      ok(await R(a.api, fx, "/dismiss-items", { items: [{ id: fx.items[1].id, quantity: 1 }] }), "dismiss")
      return { ...fx, recv: await actionOf(a, fx, "RECEIVE_RETURN_ITEM", fx.items[0].id), dis: await actionOf(a, fx, "RECEIVE_DAMAGED_RETURN_ITEM", fx.items[1].id) }
    },
    action: async ({ api, fx }) => [
      await api("POST", `/admin/returns/${fx.ret}/receive-items/${fx.recv}`, { quantity: 1, internal_note: "znovu" }),
      await api("POST", `/admin/returns/${fx.ret}/dismiss-items/${fx.dis}`, { quantity: 1 }),
      await api("DELETE", `/admin/returns/${fx.ret}/dismiss-items/${fx.dis}`),
      await api("DELETE", `/admin/returns/${fx.ret}/receive-items/${fx.recv}`),
    ],
  },
  {
    ...common,
    name: "vratka: potvrdit přijetí (sklad, kolekce)",
    fixture: async (a) => {
      const fx = await receiving(a)
      ok(await R(a.api, fx, "/receive-items", { items: [{ id: fx.items[0].id, quantity: 1 }] }), "recv")
      ok(await R(a.api, fx, "/dismiss-items", { items: [{ id: fx.items[1].id, quantity: 1 }] }), "dismiss")
      return fx
    },
    action: ({ api, fx }) => R(api, fx, "/receive/confirm", {}),
  },
  {
    ...common,
    name: "vratka: potvrdit přijetí zčásti",
    fixture: async (a) => {
      const fx = await receiving(a)
      ok(await R(a.api, fx, "/receive-items", { items: [{ id: fx.items[0].id, quantity: 1 }] }), "recv")
      return fx
    },
    action: ({ api, fx }) => R(api, fx, "/receive/confirm", {}),
  },
  { ...common, name: "vratka: zrušit přijímání", fixture: (a) => receiving(a), action: ({ api, fx }) => R(api, fx, "/receive", undefined, "DELETE") },
  // ── zrušení vratky ─────────────────────────────────────────────────────────────
  { ...common, name: "vratka: zrušit potvrzenou", fixture: (a) => requested(a), action: ({ api, fx }) => R(api, fx, "/cancel", {}) },
  {
    ...common,
    name: "vratka: zrušit přijatou (400)",
    fixture: async (a) => {
      const fx = await receiving(a)
      ok(await R(a.api, fx, "/receive-items", { items: [{ id: fx.items[0].id, quantity: 1 }] }), "recv")
      ok(await R(a.api, fx, "/receive/confirm", {}), "confirm")
      return fx
    },
    action: ({ api, fx }) => R(api, fx, "/cancel", {}),
  },
  { ...common, name: "vratka: neexistující (404)", ignoreTables: ["notification"], action: ({ api }) => api("POST", "/admin/returns/return_01NEEXISTUJE0000000000000/request-items", { items: [] }) },
]

// ── `custom_amount: null` (rs/feat-admin): cena volby znovu z ceníku ─────────────
returnScenarios.push({
  ...common,
  ignoreTables: ["notification"],
  name: "vratka: doprava zpět na cenu volby (custom_amount: null)",
  fixture: async (a) => {
    const fx = await withItems(a)
    ok(await R(a.api, fx, "/shipping-method", { shipping_option_id: await RETURN_OPTION(a), custom_amount: 40 }), "ship")
    return { ...fx, ship: await actionOf(a, fx, "SHIPPING_ADD") }
  },
  action: ({ api, fx }) => api("POST", `/admin/returns/${fx.ret}/shipping-method/${fx.ship}`, { custom_amount: null }),
})
