// Scénáře pro `admin-write-check.mjs` — akce s objednávkou (díl „vyřízení objednávek“):
// expedice, odeslání, doručení, zrušení, fáze Odesláno / předání / vyzvednutí, štítky ČP
// a Zásilkovny (jen proti mocku), úpravy objednávky, vratky, reklamace a výměny.
//
// Přípravky (objednávky) jdou přes Store API Medusy jako v `admin-write-scenarios.mjs`;
// akce pak jednou Meduse (A), jednou Rustu (B), se stejným tělem, jaké posílá admin.

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

const V1 = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"
const V2 = "variant_01M915GZTP0Y01GFDBSARQKDGG"
export const SO = { pickup: "so_01M915GZ3KPC0N2T89EE11HAMC", address: "so_01M915GZ8672EBHA5Y5CPZ6EE8" }
export const PP = { pickup: "pp_osobni-odber_pickup", dobirka: "pp_dobirka_ceska-posta" }

let ordersLib
export async function placeOrder({ prefix }, { shipping = SO.address, provider = PP.dobirka, lines = [{ variant_id: V1, quantity: 2 }, { variant_id: V2, quantity: 1 }] } = {}) {
  process.env.MEDUSA_URL ??= "http://localhost:9341"
  ordersLib ??= await import("./orders-fixtures.mjs")
  const admin = await ordersLib.adminToken()
  const store = ordersLib.client(await ordersLib.publishableKey(admin))
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  return ordersLib.placeOrder(store, { email: `${prefix}@objednavka.test`, region, lines, shipping, provider })
}

/** Objednávka + její položky (jen výrobky) a místo skladu dopravy. */
async function orderWithItems(a, opts) {
  const id = await placeOrder(a, opts)
  const o = ok(await a.api("GET", `/admin/orders/${id}?fields=id,*items,*payment_collections.payments,*fulfillments`), "order").order
  return { order: id, items: o.items.filter((i) => i.variant_id).sort((a, b) => a.variant_id.localeCompare(b.variant_id)).map((i) => ({ id: i.id, quantity: i.quantity })), payment: o.payment_collections[0]?.payments[0]?.id }
}

const LOCATION = async (api) => ok(await api("GET", "/admin/stock-locations?limit=1&fields=id"), "locs").stock_locations[0].id

async function fulfilled(a, opts) {
  const fx = await orderWithItems(a, opts)
  ok(await a.api("POST", `/admin/orders/${fx.order}/fulfillments`, { items: fx.items, location_id: await LOCATION(a.api), no_notification: false }), "fulfillment")
  const o = ok(await a.api("GET", `/admin/orders/${fx.order}?fields=id,*fulfillments`), "order").order
  return { ...fx, fulfillment: o.fulfillments.find((f) => !f.canceled_at)?.id }
}

async function shipped(a, opts) {
  const fx = await fulfilled(a, opts)
  ok(await a.api("POST", `/admin/orders/${fx.order}/fulfillments/${fx.fulfillment}/shipments`, { items: fx.items }), "shipment")
  return fx
}

const common = {
  area: "fulfil",
  fixtureSettle: 6000,
  // Číslo objednávky (display_id) jde ze sekvence — u druhé strany o jedno víc.
  // Token odkazu (HMAC id objednávky) se u dvojčat liší.
  // „Kdy: 5. 12. 2026 19:43“ v alarmu hlídky — strany běží po sobě, minuta se může překlopit.
  scrub: [/#[0-9]+/g, /\b20\d{6}\b/g, /token=[0-9a-f]{32}/g, /-[0-9A-HJKMNP-TV-Z]{26}\.pdf/g, /Kdy: \d{1,2}\. \d{1,2}\. \d{4} \d{1,2}:\d{2}/g],
  // `ordering` akcí jde ze sekvence (druhá strana má čísla o pár výš).
  ignoreKeys: ["display_id", "ordering", "confirmation_pdf_sha256", "external_id"],
  // Úroveň skladu sdílí obě strany — srovná se o kolik se změnila.
  deltaTables: ["inventory_level"],
  // Akce změn objednávky vznikají v pořadí řádků objednávky (u dvojčat jiné) a nic na ně
  // neodkazuje; `external_id` e-mailu je pořadí volání na mocku.
  ignoreIds: ["order_change_action"],
}

export const fulfilScenarios = [
  {
    ...common,
    name: "expedice: vytvořit (nativní, Česká pošta, dobírka)",
    fixture: (a) => orderWithItems(a),
    action: async ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/fulfillments`, { items: fx.items, location_id: await LOCATION(api), no_notification: false }),
  },
  {
    ...common,
    name: "expedice: odeslat (nativní shipment)",
    fixture: (a) => fulfilled(a),
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/fulfillments/${fx.fulfillment}/shipments`, { items: fx.items }),
  },
  {
    ...common,
    name: "expedice: doručeno",
    fixture: (a) => shipped(a),
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/fulfillments/${fx.fulfillment}/mark-as-delivered`, {}),
  },
  {
    ...common,
    name: "expedice: zrušit expedici",
    fixture: (a) => fulfilled(a),
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/fulfillments/${fx.fulfillment}/cancel`, {}),
  },
  {
    ...common,
    name: "objednávka: zrušit (dobírka, neodesláno)",
    fixture: (a) => orderWithItems(a),
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/cancel`, {}),
  },
]

// ── Denní práce: Odesláno, předání dopravci, hromadně ─────────────────────────────
async function inShipping(a, { fulfil = false } = {}) {
  const fx = fulfil ? await fulfilled(a) : await orderWithItems(a)
  ok(await a.api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "shipping" }), "shipping")
  return fx
}

fulfilScenarios.push(
  {
    ...common,
    name: "Denní práce: Odesláno (dobírka, bez expedice)",
    fixture: (a) => inShipping(a),
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "shipped" }),
  },
  {
    ...common,
    name: "Denní práce: Odesláno se zabalenou zásilkou",
    fixture: (a) => inShipping(a, { fulfil: true }),
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "shipped" }),
  },
  {
    ...common,
    name: "Denní práce: předáno dopravci",
    fixture: (a) => inShipping(a, { fulfil: true }),
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "handover_confirmed" }),
  },
  {
    ...common,
    name: "Denní práce: předáno dopravci znovu (nic k potvrzení)",
    fixture: (a) => inShipping(a),
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "handover_confirmed" }),
  },
  {
    ...common,
    name: "Denní práce: hromadně Odesláno",
    fixture: (a) => inShipping(a),
    action: ({ api, fx }) => api("POST", `/admin/merchant-orders/mark-shipped`, { order_ids: [fx.order] }),
  },
  {
    ...common,
    name: "Denní práce: Odesláno nezaplacené (→ Medusa)",
    fixture: (a) => orderWithItems(a, { shipping: SO.pickup, provider: PP.pickup }),
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "shipped" }),
    errorAlarms: true,
  },
)

// ── sledování zásilky ČP (widget na detailu objednávky; simulace jen v testu) ─────
// Obě strany: CP_TRACKING_SIMULATE=1, bez nAPI (veřejné sledování ČP → mock).
const MOCK_URL = process.env.AW_MOCK ?? "http://127.0.0.1:9342"
const PUBLIC_TRACKING = "GET /ext/b2c.cpost.cz/services/ParcelHistory/getDataAsJson"
const mockReplies = (list) => fetch(`${MOCK_URL}/__mock/replies`, { method: "POST", body: JSON.stringify(list) })

/** Zabalená dobírka se štítkem (číslo zásilky v metadatech), volitelně už sledovaná. */
async function labelled(a, { start = true, code = "DR0012345678M" } = {}) {
  const fx = await fulfilled(a)
  await a.db.query(`update "order" set metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb where id = $1`, [fx.order, JSON.stringify({ cp_label_tracking: code })])
  if (start) ok(await a.api("POST", `/admin/merchant-orders/${fx.order}/tracking`, { action: "start" }), "start")
  return fx
}
const track = (api, fx, body) => api("POST", `/admin/merchant-orders/${fx.order}/tracking`, body)
const tracking = { ...common, ignoreKeys: [...common.ignoreKeys, "seen_at"], scrub: [...common.scrub, /\b20\d\d-\d\d-\d\d\b/g] }

fulfilScenarios.push(
  { ...tracking, name: "sledování: stav bez záznamu", fixture: (a) => labelled(a, { start: false }), action: ({ api, fx }) => api("GET", `/admin/merchant-orders/${fx.order}/tracking`) },
  { ...tracking, name: "sledování: začít sledovat", fixture: (a) => labelled(a, { start: false }), action: ({ api, fx }) => track(api, fx, { action: "start" }) },
  { ...tracking, name: "sledování: začít bez čísla zásilky", fixture: (a) => fulfilled(a), action: ({ api, fx }) => track(api, fx, { action: "start" }) },
  { ...tracking, name: "sledování: obnovit bez záznamu", fixture: (a) => labelled(a, { start: false }), action: ({ api, fx }) => track(api, fx, { action: "refresh" }) },
  { ...tracking, name: "sledování: neznámá akce a stav", fixture: (a) => labelled(a), action: async ({ api, fx }) => [await track(api, fx, { action: "x" }), await track(api, fx, { action: "simulate", state: "99" })] },
  // Předání: brána (dobírka projde) → fáze Odesláno → shipment otevřené expedice → odběratelé
  // (faktura iDoklad u dobírky, e-mail „odesláno“, balné), e-mail majitelce o fázi.
  { ...tracking, name: "sledování: simulace předání (21)", fixture: (a) => labelled(a), action: ({ api, fx }) => track(api, fx, { action: "simulate", state: "21" }), settle: 4000 },
  // Převzato bez „21“: předání dopočtené, shipment, objednávka dokončená.
  { ...tracking, name: "sledování: simulace převzato (91)", fixture: (a) => labelled(a), action: ({ api, fx }) => track(api, fx, { action: "simulate", state: "91" }), settle: 4000 },
  {
    ...tracking,
    name: "sledování: uloženo, problém, vrácení, reset",
    fixture: (a) => labelled(a),
    action: async ({ api, fx }) => [
      await track(api, fx, { action: "simulate", state: "82" }),
      await track(api, fx, { action: "simulate", state: "8E" }),
      await track(api, fx, { action: "simulate", state: "95" }),
      await track(api, fx, { action: "simulate", state: "95" }),
      await track(api, fx, { action: "reset" }),
    ],
    settle: 4000,
  },
  {
    ...tracking,
    name: "sledování: obnovit z veřejného sledování (mock)",
    fixture: (a) => labelled(a),
    action: async ({ api, fx }) => {
      await mockReplies([{ route: PUBLIC_TRACKING, status: 200, body: [{ id: "DR0012345678M", states: { state: [
        { id: "-M", date: "2026-11-30", text: "Obdrženy údaje k zásilce", postcode: null, postoffice: null },
        { id: "21", date: "2026-12-01", text: "Podaná zásilka", postcode: "60200", postoffice: "Brno 2" },
        { id: "8T", date: "2026-12-02", text: "Chybně směrovaná", postcode: "70030", postoffice: "Ostrava 30" },
      ] } }] }])
      const r = await track(api, fx, { action: "refresh" })
      await mockReplies([])
      return r
    },
    settle: 4000,
  },
  {
    ...tracking,
    name: "sledování: obnovit — ČP zásilku nezná, pak nedostupná",
    fixture: (a) => labelled(a),
    action: async ({ api, fx }) => {
      await mockReplies([{ route: PUBLIC_TRACKING, status: 200, body: [{ id: "DR0012345678M", states: { state: { id: "-3", date: "", text: "Zásilka tohoto podacího čísla není v evidenci." } } }] }])
      const a = await track(api, fx, { action: "refresh" })
      await mockReplies([{ route: PUBLIC_TRACKING, status: 500, body: { error: "down" } }])
      const b = await track(api, fx, { action: "refresh" })
      await mockReplies([])
      return [a, b]
    },
  },
)

// ── štítek ČP (bez přístupů k nAPI — tak běží testovací prostředí) ───────────────
fulfilScenarios.push(
  { ...common, name: "štítek: stav (dobírka na adresu)", fixture: (a) => orderWithItems(a), action: ({ api, fx }) => api("GET", `/admin/merchant-orders/${fx.order}/label`) },
  { ...common, name: "štítek: lístek jen pro zakázku (žádná není)", fixture: (a) => orderWithItems(a), action: ({ api, fx }) => api("GET", `/admin/merchant-orders/${fx.order}/label?parcel=zakazka`) },
  { ...common, name: "štítek: stav zabalené (dobírka)", fixture: (a) => fulfilled(a), action: ({ api, fx }) => api("GET", `/admin/merchant-orders/${fx.order}/label?parcel=stock`) },
  { ...common, name: "štítek: neexistující objednávka", action: ({ api }) => api("GET", `/admin/merchant-orders/order_01NEEXISTUJE0000000000000/label`) },
  { ...common, name: "štítek: vygenerovat bez přístupů", fixture: (a) => orderWithItems(a), action: ({ api, fx }) => api("POST", `/admin/merchant-orders/${fx.order}/label`, { size: "M", packages: 1 }) },
)

// ── díl „ftgaps“: vyzvednutí u pultu, neplatný stav, stránka Štítky ────────────────────
// Vyzvednuto = zachycení platby u pultu, expedice, shipment, fáze Odesláno, dokončení
// (`completePersonalPickupWorkflow`); u zásilky odmítnuto.
fulfilScenarios.push(
  {
    ...common,
    name: "Denní práce: vyzvednuto a zaplaceno (osobní odběr)",
    fixture: (a) => orderWithItems(a, { shipping: SO.pickup, provider: PP.pickup }),
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "pickup_collected" }),
    settle: 4000,
  },
  {
    ...common,
    name: "Denní práce: vyzvednuto po zaplacení u pultu",
    fixture: async (a) => {
      const fx = await orderWithItems(a, { shipping: SO.pickup, provider: PP.pickup })
      ok(await a.api("POST", `/admin/merchant-orders/${fx.order}/pickup-paid`, {}), "pickup-paid")
      return fx
    },
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "pickup_collected" }),
    settle: 4000,
  },
  // Cesta bez id (`:id`) = stejný klíč alarmu u obou stran: druhá ho už jen sloučí.
  { ...common, ignoreTables: ["notification"], name: "Denní práce: vyzvednuto u zásilky (400) a neplatný stav (400)", fixture: (a) => orderWithItems(a), action: async ({ api, fx }) => [await api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "pickup_collected" }), await api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "nesmysl" })] },
  { ...common, name: "Štítky: seznam (stránka Štítky)", action: ({ api }) => api("GET", "/admin/shipping-labels") },
)
