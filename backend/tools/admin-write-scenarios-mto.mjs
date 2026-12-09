// Scénáře pro `admin-write-check.mjs` — „Zrušit zakázku“ ze žádosti
// (`POST /admin/return-requests/:id/cancel-production`, díl „returns“): čistá zakázka
// (objednávka se zruší), smíšená objednávka (řádek zakázky odebere nativní úprava
// objednávky), chyby. Objednávka zaplacená poukazem (systémová platba za 0 Kč), zakázku
// zakládá odběratel `initialize-merchant-order`.

import { SO } from "./admin-write-scenarios-fulfil.mjs"
import { common as ccommon } from "./admin-write-scenarios-claims.mjs"

const V1 = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"
const MTO = "variant_01M915H0KJCKSVSKWX589638SJ"

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

let ordersLib
async function mtoOrder(a, { mixed = false } = {}) {
  ordersLib ??= await import("./orders-fixtures.mjs")
  const admin = await ordersLib.adminToken()
  const store = ordersLib.client(await ordersLib.publishableKey(admin))
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  const code = ok(await a.api("POST", "/admin/gift-vouchers", { kind: "physical", value: 9000, buyer_name: a.prefix, payment: "cash", paid: true, send: false }), "poukaz").gift_voucher?.code
  const lines = [{ variant_id: MTO, quantity: 1, metadata: { made_to_order: { specification: "" } } }, ...(mixed ? [{ variant_id: V1, quantity: 1 }] : [])]
  const id = await ordersLib.placeOrder(store, { email: `${a.prefix}@objednavka.test`, region, lines, shipping: SO.pickup, provider: "pp_system_default", madeToOrder: true, promo: code })
  for (let i = 0; i < 40; i++) {
    if ((await a.db.query("select 1 from production_order where order_id = $1 and deleted_at is null", [id])).rows.length) break
    await new Promise((r) => setTimeout(r, 250))
  }
  const o = ok(await a.api("GET", `/admin/orders/${id}?fields=id,display_id,email,*items`), "order").order
  return { order: id, display_id: o.display_id, email: o.email, items: o.items, code }
}

/** Žádost k objednávce (`odstoupeni`) zapsaná rovnou do DB. */
async function withRequest(a, fx, { status = "approved", line = true } = {}) {
  const mto = fx.items.find((i) => i.variant_id === MTO)
  const id = `${a.prefix}rr`
  const lines = line ? [{ line_item_id: mto.id, title: mto.title, quantity: 1, unit_price: 0, total: 0, currency_code: "czk" }] : []
  await a.db.query(
    `insert into return_request (id, order_id, order_display_id, email, customer_name, reason, kind, line_items, status, resolution, protocol_number, channel, submitted_at, created_at, updated_at)
     values ($1, $2, $3, $4, 'Rs Mto', 'Rozmyslel jsem si to (rs-returns).', 'odstoupeni', $5, $6, 'refund', $7, 'online', now(), now(), now())`,
    [id, fx.order, String(fx.display_id), fx.email, JSON.stringify(lines), status, `ODS-2026-${fx.display_id}`],
  )
  return { ...fx, rr: id }
}

const common = {
  ...ccommon,
  area: "mtocancel",
  fixtureSettle: 6000,
  scrub: [...ccommon.scrub, /-2026-\d+/g, /protokol-[a-z0-9-]+\.pdf/g, /X-Amz-[A-Za-z]+=[^&"]+/g, /[0-9a-f]{10}(?=:20\d\d-)/g, /(?<=[a-z]-)[0-9a-f]{10}\b/g],
  ignoreKeys: [...ccommon.ignoreKeys, "order_display_id", "stage_changed_by", "by"],
  ignoreCalls: [/^\/api\/internal\/pdf\/render/],
  extraIds: ({ fx }) => ({ kod: fx.code }),
}

const cp = (api, fx, body = {}) => api("POST", `/admin/return-requests/${fx.rr}/cancel-production`, body)

export const mtoScenarios = [
  { ...common, name: "zakázka: zrušit ze žádosti (čistá zakázka)", fixture: async (a) => withRequest(a, await mtoOrder(a)), action: ({ api, fx }) => cp(api, fx, { note: "Dohodnuto se zákazníkem." }) },
  { ...common, name: "zakázka: zrušit ze žádosti (s dalším zbožím — úprava objednávky)", fixture: async (a) => withRequest(a, await mtoOrder(a, { mixed: true })), action: ({ api, fx }) => cp(api, fx, {}) },
  { ...common, name: "zakázka: zrušit u nerozhodnuté žádosti (400)", fixture: async (a) => withRequest(a, await mtoOrder(a), { status: "pending" }), action: ({ api, fx }) => cp(api, fx, {}) },
  {
    ...common,
    name: "zakázka: zrušit podruhé (400)",
    fixture: async (a) => {
      const fx = await withRequest(a, await mtoOrder(a))
      ok(await cp(a.api, fx, {}), "první zrušení")
      await a.db.query("update return_request set status = 'approved' where id = $1", [fx.rr])
      return fx
    },
    action: ({ api, fx }) => cp(api, fx, {}),
  },
]

// ── vrácení peněz u objednávky se zakázkou (strop zakázky, záloha) ─────────────────
import { CARD, capturedOrder } from "./admin-write-scenarios-claims.mjs"

/** Zakázka zaplacená kartou (záloha přes kolekci zakázky, mock ComGate „zaplaceno“). */
async function mtoCardOrder(a, { mixed = false } = {}) {
  ordersLib ??= await import("./orders-fixtures.mjs")
  const admin = await ordersLib.adminToken()
  const store = ordersLib.client(await ordersLib.publishableKey(admin))
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  const lines = [{ variant_id: MTO, quantity: 1, metadata: { made_to_order: { specification: "" } } }, ...(mixed ? [{ variant_id: V1, quantity: 1 }] : [])]
  const id = await ordersLib.placeOrder(store, { email: `${a.prefix}@objednavka.test`, region, lines, shipping: SO.address, madeToOrder: true, ...CARD, sessionData: { ...CARD.sessionData, delivery: "HOME_DELIVERY" } })
  for (let i = 0; i < 40; i++) {
    if ((await a.db.query("select 1 from production_order where order_id = $1 and deleted_at is null", [id])).rows.length) break
    await new Promise((r) => setTimeout(r, 250))
  }
  await new Promise((r) => setTimeout(r, 2500))
  const o = ok(await a.api("GET", `/admin/orders/${id}?fields=id,display_id,email,*items`), "order").order
  return { order: id, display_id: o.display_id, email: o.email, items: o.items }
}

const rf = (api, fx, body) => api("POST", `/admin/return-requests/${fx.rr}/refund`, body)

mtoScenarios.push(
  { ...common, name: "zakázka: vrátit zálohu kartou (scope deposit)", fixture: async (a) => withRequest(a, await mtoCardOrder(a)), action: ({ api, fx }) => rf(api, fx, { scope: "deposit", skip_goods_check: true }) },
  // Řádek zakázky v košíku: strop = zaplaceno za zakázku (`commissionPaidRemaining`). „Vrátit vše“
  // se seříznutím by záviselo na pořadí položek objednávky (u dvojčat jiné).
  { ...common, name: "zakázka: vrátit řádek zakázky u smíšené (strop zakázky)", fixture: async (a) => withRequest(a, await mtoCardOrder(a, { mixed: true })), action: ({ api, fx }) => rf(api, fx, { lines: [{ type: "item", line_item_id: fx.items.find((i) => i.variant_id === MTO).id, quantity: 1 }], skip_goods_check: true }) },
  {
    ...common,
    name: "zakázka: záloha u objednávky bez zakázky (400)",
    fixture: async (a) => {
      const fx = await capturedOrder(a)
      const o = ok(await a.api("GET", `/admin/orders/${fx.order}?fields=id,display_id,email,*items`), "order").order
      return withRequest(a, { ...fx, display_id: o.display_id, email: o.email, items: o.items.map((i) => ({ ...i, variant_id: i.variant_id === V1 ? MTO : i.variant_id })) }, { line: false })
    },
    action: ({ api, fx }) => rf(api, fx, { scope: "deposit", skip_goods_check: true }),
  },
)
