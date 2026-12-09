// Scénáře pro `admin-write-check.mjs --carriers` — díl „carriers“: podání u České pošty přes
// nAPI (štítek z widgetu, vícekusová zásilka, odmítnutí), Zásilkovna (createPacket /
// cancelPacket při expedici) a kurzy (zrušení s vrácením, změna počtu osob s doplatkem).
//
// Běží jen se stackem `checkout-stack.mjs --carriers` (Medusa i Rust mají všech šest
// BALIKOVNA_API_* a PACKETA_API_KEY, obojí míří na mock). nAPI hraje mock: ověří podpis
// (`sig` v záznamu volání), vrátí čísla zásilek a PDF štítku se stránkou na balík; odmítnutí
// řídí hmotnost z widgetu (13.13 = odmítnuto s 200, 14.14 = HTTP 400, 15.15 = bez čísla,
// 16.16 = odmítnuto bez detailu). Čísla zásilek počítá mock od resetu — strany mají stejná.

import { editOrder, storeCall, V, SO, PP } from "./admin-write-scenarios-edits.mjs"

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}
const MOCK_URL = process.env.AW_MOCK ?? "http://127.0.0.1:9362"
const mockReset = () => fetch(`${MOCK_URL}/__mock/reset`, { method: "POST" })
export const SO_BALIKOVNA = "so_01M915GZAJ8WQK58XVRW0CFFCK"

let lib
let pk
const libs = async () => {
  process.env.MEDUSA_URL ??= "http://localhost:9361"
  lib ??= await import("./orders-fixtures.mjs")
  pk ??= await lib.publishableKey(await lib.adminToken())
  return { lib, store: lib.client(pk) }
}

/** Objednávka s metadaty košíku (výdejna Balíkovny / Zásilkovny). */
async function orderWith(a, { shipping = SO.address, provider = PP.dobirka, metadata, lines = [{ variant_id: V.krmitko, quantity: 1 }, { variant_id: V.miska, quantity: 2 }] } = {}) {
  const { lib: l, store } = await libs()
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  const id = await l.placeOrder(store, { email: `${a.prefix}@stitek.test`, region, lines, shipping, provider, metadata, ...(provider === PP.card ? card : {}) })
  // Odběratelé `order.placed` v Meduse přepisují metadata objednávky celá — podání až po nich.
  await new Promise((r) => setTimeout(r, 4000))
  return { order: id }
}

/** Karta přes mock ComGate (zaplaceno před dokončením košíku). */
const card = {
  sessionData: { method: "CARD_CZ_CSOB_2", first_name: "Rs", last_name: "Stitek", country_code: "cz", delivery: "PICKUP", lang: "cs" },
  afterSession: async (session) => {
    const trans = session?.data?.transId
    if (!trans) throw new Error("ComGate relace bez transId")
    await fetch(`${MOCK_URL}/__mock/comgate/${trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAID" }) })
  },
}

const BALIKOVNA_POINT = { balikovna_point_id: "B11000", balikovna_point_zip: "11000", balikovna_point_name: "Praha 1", balikovna_point_address: "Jindřišská 14, 11000 Praha" }

const common = {
  area: "carriers",
  needs: "carriers",
  fixtureSettle: 5000,
  settle: 5000,
  // Klíč souboru štítku nese číslo objednávky (`-212-<ULID>.pdf`).
  scrub: [/-\d+-[0-9A-HJKMNP-TV-Z]{26}\.pdf/g, /#[0-9]+/g, /\b20\d{6}\b/g, /token=[0-9a-f]{32}/g, /-[0-9A-HJKMNP-TV-Z]{26}\.pdf/g, /MOCK-\d{4}-[0-9A-Z]{4}/g, /-\d+\.pdf/g, /\b\d{10}\b/g, /Kdy: \d{1,2}\. \d{1,2}\. \d{4} \d{1,2}:\d{2}/g],
  ignoreKeys: ["display_id", "order_display_id", "ordering", "confirmation_pdf_sha256", "external_id"],
  deltaTables: ["inventory_level"],
  ignoreIds: ["order_change_action"],
}

const label = (api, fx, body, q = "") => api("POST", `/admin/merchant-orders/${fx.order}/label${q}`, body)

export const carrierScenarios = [
  // ── ČP: podání přes nAPI ───────────────────────────────────────────────────────
  { ...common, name: "štítek ČP: dobírka na adresu (M, 1 balík)", fixture: (a) => orderWith(a), action: ({ api, fx }) => label(api, fx, { size: "M", packages: 1 }) },
  {
    ...common,
    name: "štítek ČP: karta, 3 balíky L, váha a křehké (PDF po balících)",
    fixture: (a) => orderWith(a, { provider: PP.card }),
    action: ({ api, fx }) => label(api, fx, { size: "L", packages: 3, weight_kg: 4.5, fragile: true }),
  },
  {
    ...common,
    name: "štítek ČP: 9 balíků → 5, výchozí váha",
    fixture: (a) => orderWith(a),
    action: ({ api, fx }) => label(api, fx, { size: "M", packages: 9 }),
  },
  {
    ...common,
    name: "štítek ČP: GET vícekusové zásilky (PDF rozdělené)",
    fixture: async (a) => {
      const fx = await orderWith(a, { provider: PP.card })
      await mockReset()
      ok(await label(a.api, fx, { size: "S", packages: 2 }), "label")
      return fx
    },
    action: ({ api, fx }) => api("GET", `/admin/merchant-orders/${fx.order}/label`),
  },
  {
    ...common,
    name: "štítek ČP: znovu (zásilka už podaná → týž štítek)",
    fixture: async (a) => {
      const fx = await orderWith(a)
      await mockReset()
      ok(await label(a.api, fx, { size: "M" }), "label")
      return fx
    },
    action: ({ api, fx }) => label(api, fx, { size: "S", packages: 2 }),
  },
  {
    ...common,
    name: "štítek ČP: Balíkovna, zkušební výdejna (?test=1), 4 balíky → 1",
    fixture: (a) => orderWith(a, { shipping: SO_BALIKOVNA, provider: PP.card, metadata: BALIKOVNA_POINT }),
    action: ({ api, fx }) => label(api, fx, { size: "S", packages: 4, fragile: true, weight_kg: 1.2 }, "?test=1"),
  },
  { ...common, name: "štítek ČP: odmítnuto s 200 (261)", fixture: (a) => orderWith(a), action: ({ api, fx }) => label(api, fx, { size: "M", weight_kg: 13.13 }) },
  { ...common, name: "štítek ČP: HTTP 400 od ČP", fixture: (a) => orderWith(a), action: ({ api, fx }) => label(api, fx, { size: "XL", weight_kg: 14.14 }) },
  { ...common, name: "štítek ČP: přijato bez čísla zásilky", fixture: (a) => orderWith(a), action: ({ api, fx }) => label(api, fx, { weight_kg: 15.15 }) },
  { ...common, name: "štítek ČP: odmítnuto bez detailu, neplatné volby", fixture: (a) => orderWith(a), action: ({ api, fx }) => label(api, fx, { size: "XXL", packages: "x", weight_kg: 16.16, fragile: "ano" }) },
  { ...common, name: "štítek ČP: osobní odběr nejde", fixture: (a) => orderWith(a, { shipping: SO.pickup, provider: PP.pickup }), action: ({ api, fx }) => label(api, fx, {}) },
  { ...common, name: "štítek ČP: neexistující objednávka", action: ({ api }) => api("POST", `/admin/merchant-orders/order_01NEEXISTUJE0000000000000/label`, {}) },
]

// ── ČP: zrušení podané zásilky (storno v nAPI není — jen záznam) ───────────────────
carrierScenarios.push({
  ...common,
  name: "štítek ČP: zrušit expedici podané zásilky",
  fixture: async (a) => {
    const fx = await orderWith(a)
    await mockReset()
    ok(await label(a.api, fx, { size: "M" }), "label")
    const o = ok(await a.api("GET", `/admin/orders/${fx.order}?fields=id,*fulfillments`), "order").order
    return { ...fx, fulfillment: o.fulfillments.find((f) => !f.canceled_at)?.id }
  },
  action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/fulfillments/${fx.fulfillment}/cancel`, {}),
})

// ── Zásilkovna: createPacket při expedici, cancelPacket při zrušení ───────────────
const LOCATION = "sloc_01M915GYVSKKV33F5ZWFVDE1N6"
const PACKETA_OPTION = "rs-carriers — Zásilkovna"

/** Volba Zásilkovny (poskytovatel `packeta_packeta` u skladu) — jen v kopii DB, po scénáři pryč. */
async function packetaOption(a) {
  const list = ok(await a.api("GET", `/admin/shipping-options?q=${encodeURIComponent("rs-carriers")}&limit=5&fields=id,name`), "options").shipping_options
  const found = list.find((o) => o.name === PACKETA_OPTION)
  if (found) return found.id
  await a.api("POST", `/admin/stock-locations/${LOCATION}/fulfillment-providers`, { add: ["packeta_packeta"] })
  const r = ok(
    await a.api("POST", "/admin/shipping-options", {
      name: PACKETA_OPTION,
      service_zone_id: "serzo_01M915GZ0W8BFHJARM17J8QCXQ",
      shipping_profile_id: "sp_01M915FVGZ7RVWQJASJRQ6NRE0",
      provider_id: "packeta_packeta",
      price_type: "flat",
      type: { label: "Zásilkovna", description: "rs-carriers", code: "packeta" },
      data: { id: "packeta_pickup" },
      prices: [{ currency_code: "czk", amount: 89 }],
      rules: [
        { attribute: "enabled_in_store", operator: "eq", value: "true" },
        { attribute: "is_return", operator: "eq", value: "false" },
      ],
    }),
    "packeta option",
  )
  return r.shipping_option.id
}

async function dropPacketaOption({ api }) {
  const so = (await api("GET", "/admin/shipping-options?q=rs-carriers&limit=20&fields=id,name")).body?.shipping_options ?? []
  for (const o of so.filter((o) => o.name === PACKETA_OPTION)) await api("DELETE", `/admin/shipping-options/${o.id}`)
}

/** Objednávka se Zásilkovnou (karta) a výdejnou v metadatech doručovací adresy. */
async function packetaOrder(a, point = "1234") {
  const so = await packetaOption(a)
  const fx = { ...(await editOrder(a, { shipping: so })), so }
  if (point) {
    await a.db.query(
      `update order_address set metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb where id = (select shipping_address_id from "order" where id = $1)`,
      [fx.order, JSON.stringify({ packeta_pickup_point: point, email: `${a.prefix}@zasilkovna.test` })],
    )
  }
  return fx
}
const fulfil = (api, fx) => api("POST", `/admin/orders/${fx.order}/fulfillments`, { items: fx.items.map(({ id, quantity }) => ({ id, quantity })), location_id: LOCATION, no_notification: false })
async function packetaFulfilled(a, point) {
  const fx = await packetaOrder(a, point)
  await mockReset()
  ok(await fulfil(a.api, fx), "fulfillment")
  const o = ok(await a.api("GET", `/admin/orders/${fx.order}?fields=id,*fulfillments`), "order").order
  return { ...fx, fulfillment: o.fulfillments.find((f) => !f.canceled_at)?.id }
}
// Volba Zásilkovny může zůstat z dřívějška; číslo objednávky v XML (`number`) jde ze sekvence.
const packeta = { ...common, cleanup: dropPacketaOption, extraIds: ({ fx }) => ({ so: fx.so }), scrub: [/<number>\d+<\/number>/g, ...common.scrub] }

carrierScenarios.push(
  // `metadata.confirmation_pdf_*` objednávky přípravku: odběratelé `order.placed` Medusy si metadata
  // přepisují souběžně a klíč PDF potvrzení občas ztratí (změřeno 6./7. 12.: v kopii DB jednou u A,
  // jindy u B, i když ho přípravek před expedicí počkal; celý běh 7. 12. i u createPacket). Akce
  // metadata nemění (rozdíl DB obou stran je bez `metadata`) — v odpovědi se proto stav přípravku
  // nesrovnává (jako claims a returns).
  { ...packeta, ignoreKeys: [...common.ignoreKeys, "confirmation_pdf_key", "confirmation_pdf_url", "confirmation_pdf_at"], name: "Zásilkovna: expedice podá zásilku (createPacket)", fixture: (a) => packetaOrder(a), action: ({ api, fx }) => fulfil(api, fx) },
  { ...packeta, ignoreKeys: [...common.ignoreKeys, "confirmation_pdf_key", "confirmation_pdf_url", "confirmation_pdf_at", "idoklad_invoice_pdf_url", "idoklad_invoice_pdf_key"], name: "Zásilkovna: zrušení expedice stornuje zásilku (cancelPacket)", fixture: (a) => packetaFulfilled(a), action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/fulfillments/${fx.fulfillment}/cancel`, {}) },
  { ...packeta, name: "Zásilkovna: bez výdejního místa", fixture: (a) => packetaOrder(a, null), action: ({ api, fx }) => fulfil(api, fx) },
  { ...packeta, name: "Zásilkovna: podání odmítnuto (neznámá výdejna)", fixture: (a) => packetaOrder(a, "9999"), action: ({ api, fx }) => fulfil(api, fx) },
  // Záměrná odchylka: Medusa volá Zásilkovnu až posledním krokem workflow a po chybě kompenzuje
  // jen někdy (zůstane potvrzená změna objednávky s novou verzí, nebo jen `updated_at`) — Rust
  // nezapíše nic. Srovnává se odpověď, volání a ostatní tabulky.
  { ...packeta, ignoreTables: ["order", "order_change", "order_change_action", "order_item", "order_summary", "order_shipping", "inventory_level", "reservation_item"], name: "Zásilkovna: storno odmítnuto", fixture: (a) => packetaFulfilled(a, "8888"), action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/fulfillments/${fx.fulfillment}/cancel`, {}) },
)

// ── kurzy: zrušení s vrácením peněz, změna počtu osob s doplatkem / vrácením ─────
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
const backendEnv = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../backend/.env"), "utf8")
const envOf = (k) => backendEnv.split(/\r?\n/).find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1).replace(/^"(.*)"$/, "$1")
const reservationToken = (id) => crypto.createHmac("sha256", envOf("JWT_SECRET") || envOf("COOKIE_SECRET") || "").update(`course-reservation:${id}`).digest("hex").slice(0, 32)
const ulid = () => {
  const A = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
  let t = Date.now()
  let s = ""
  for (let i = 0; i < 10; i++) {
    s = A[t % 32] + s
    t = Math.floor(t / 32)
  }
  for (let i = 0; i < 16; i++) s += A[Math.floor(Math.random() * 32)]
  return s
}
/** Termín kurzu za `days` dní (vlastní pro každou stranu). */
async function courseTerm(a, { days = 10, capacity = 6 } = {}) {
  const id = ulid()
  await a.db.query(
    `insert into course_term (id, title, location, starts_at, duration_minutes, capacity, price_single, raw_price_single, status)
     values ($1, $2, 'Ateliér (rs-carriers)', now() + ($3 || ' days')::interval, 150, $4, 900, '{"value":"900","precision":20}', 'published')`,
    [id, `Kurz ${a.prefix}`, String(days), capacity],
  )
  return id
}
// Čte se až za běhu: `admin-write-check.mjs` nastaví `MEDUSA_URL` (strana A) po načtení scénářů.
const medusa = () => process.env.MEDUSA_URL ?? "http://localhost:9361"
const booking = (a, term, extra = {}) => ({
  term_id: term, name: "Rs Kurzistka", email: `${a.prefix}@kurz.test`, phone: "+420777000999", party_size: 2, payment_method: "on_site",
  terms_accepted: true, exception_ack: true, photo_consent: true, terms_version: "2026-11-03", client_accepted_at: "2026-12-05T10:00:00.000Z", ...extra,
})
const paySession = async (db, base, sessionSql, id) => {
  const { rows } = await db.query(sessionSql, [id])
  const trans = rows[0]?.trans
  if (!trans) throw new Error(`bez transakce ComGate (${id})`)
  await fetch(`${MOCK_URL}/__mock/comgate/${trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAID" }) })
  const h = await fetch(`${base}/hooks/payment/pp_comgate_comgate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transId: trans }) })
  return { status: h.status, body: await h.json().catch(() => null), engine: h.headers.get("x-engine") }
}
const RES_SESSION = "select ps.data->>'transId' as trans from course_reservation cr join payment_session ps on ps.id = cr.payment_session_id where cr.id = $1"
const SUP_SESSION = "select ps.data->>'transId' as trans from course_payment_request r join payment_session ps on ps.id = r.payment_session_id where r.reservation_id = $1 and r.type = 'supplement' and r.status = 'pending' order by r.created_at desc limit 1"

/** Rezervace (přes Medusu), online zaplacená ověřeným oznámením, nebo na místě. */
async function courseReservation(a, { online = true, party = 2, capacity = 6, waitlist = false } = {}) {
  const term = await courseTerm(a, { capacity })
  const r = ok(await storeCall(medusa(), "POST", "/store/courses/reservations", booking(a, term, { party_size: party, payment_method: online ? "online" : "on_site" })), "reservation")
  const id = r.reservation_id
  if (online) {
    await paySession(a.db, medusa(), RES_SESSION, id)
    await new Promise((res) => setTimeout(res, 4000))
  }
  if (waitlist) {
    ok(await storeCall(medusa(), "POST", "/store/courses/waitlist", { term_id: term, name: "Rs Čekatel", email: `${a.prefix}-ceka@kurz.test`, phone: "+420777000555", party_size: 1, terms_accepted: true }), "waitlist")
  }
  return { term, reservation: id, token: reservationToken(id) }
}
const resCall = (base, fx, p, body) => storeCall(base, "POST", `/store/courses/reservations/${fx.reservation}${p}?token=${fx.token}`, body)
const courseC = {
  ...common,
  fixtureSettle: 3000,
  settle: 6000,
  scrub: [/pozvanka-[0-9a-f]{8}/g, ...common.scrub, /\b[0-9a-f]{32}\b/g, /Kurz aw3[ab][0-9a-z]+/g, /\b\d{1,2}\. \d{1,2}\. \d{4} \d{2}:\d{2}\b/g, /:\d{13}\b/g],
  extraIds: ({ fx }) => ({ term: fx.term, reservation: fx.reservation }),
}

carrierScenarios.push(
  { ...courseC, name: "kurz: zrušení zaplacené rezervace — vrácení přes ComGate, čekatelé", fixture: (a) => courseReservation(a, { capacity: 2, waitlist: true }), action: ({ base, fx }) => resCall(base, fx, "/cancel", {}) },
  { ...courseC, name: "kurz: zrušení rezervace na místě (nic k vrácení)", fixture: (a) => courseReservation(a, { online: false }), action: async ({ base, fx }) => [await resCall(base, fx, "/cancel", {}), await resCall(base, fx, "/cancel", {})] },
  { ...courseC, name: "kurz: víc osob u zaplacené → doplatek (rozpracovaná změna)", fixture: (a) => courseReservation(a), action: ({ base, fx }) => resCall(base, fx, "/edit", { party_size: 3 }) },
  {
    ...courseC,
    name: "kurz: doplatek zaplacen → změna platí, faktura, potvrzení",
    fixture: async (a) => {
      const fx = await courseReservation(a)
      ok(await resCall(medusa(), fx, "/edit", { party_size: 4 }), "edit")
      return fx
    },
    action: ({ base, fx, db }) => paySession(db, base, SUP_SESSION, fx.reservation),
    settle: 8000,
  },
  {
    ...courseC,
    name: "kurz: doplatek zaplacen, ale termín mezitím plný → vrácení",
    fixture: async (a) => {
      const fx = await courseReservation(a, { capacity: 4 })
      ok(await resCall(medusa(), fx, "/edit", { party_size: 4 }), "edit")
      ok(await storeCall(medusa(), "POST", "/store/courses/reservations", booking(a, fx.term, { party_size: 2, email: `${a.prefix}-jiny@kurz.test` })), "other")
      return fx
    },
    action: ({ base, fx, db }) => paySession(db, base, SUP_SESSION, fx.reservation),
    settle: 8000,
  },
  { ...courseC, name: "kurz: méně osob u zaplacené → vrácení rozdílu", fixture: (a) => courseReservation(a, { party: 3 }), action: ({ base, fx }) => resCall(base, fx, "/edit", { party_size: 1 }) },
  { ...courseC, name: "kurz: změna osob na místě, plný termín, stejný počet", fixture: (a) => courseReservation(a, { online: false, capacity: 4 }), action: async ({ base, fx }) => [
    await resCall(base, fx, "/edit", { party_size: 3 }),
    await resCall(base, fx, "/edit", { party_size: 5 }),
    await resCall(base, fx, "/edit", { party_size: 3 }),
    await resCall(base, fx, "/edit", { party_size: 0 }),
  ] },
  {
    ...courseC,
    name: "kurz: náhled, zaplatit doplatek (živý / po zrušení nový), zahodit změnu",
    fixture: async (a) => {
      const fx = await courseReservation(a)
      ok(await resCall(medusa(), fx, "/edit", { party_size: 3 }), "edit")
      return fx
    },
    action: async ({ base, fx, db }) => {
      const out = [await resCall(base, fx, "/edit/preview", { party_size: 5 }), await resCall(base, fx, "/edit/preview", { party_size: 9 }), await resCall(base, fx, "/pay", {})]
      const { rows } = await db.query(SUP_SESSION, [fx.reservation])
      await fetch(`${MOCK_URL}/__mock/comgate/${rows[0].trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "CANCELLED" }) })
      out.push(await resCall(base, fx, "/pay", {}), await resCall(base, fx, "/edit/discard", {}), await resCall(base, fx, "/pay", {}))
      return out
    },
  },
)

// ── ČP: nativní expedice s přístupy (podání přes nAPI) ─────────────────────────────
carrierScenarios.push({
  ...common,
  name: "expedice ČP s přístupy: nativní vytvoření podá zásilku",
  fixture: async (a) => {
    const fx = await orderWith(a)
    const o = ok(await a.api("GET", `/admin/orders/${fx.order}?fields=id,*items`), "order").order
    return { ...fx, items: o.items.filter((i) => i.requires_shipping).map((i) => ({ id: i.id, quantity: i.quantity })) }
  },
  action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/fulfillments`, { items: fx.items, location_id: LOCATION, no_notification: false }),
})

// ── kurzy: zrušení celého termínu se zaplacenou kartou (rs/feat-admin) ─────────────
// Karta se vrátí přes ComGate (`refundCourseReservation`), na místě zaplacená jde do ručního
// vrácení, nezaplacená jen e-mail; odpověď `paid_online` / `refunds` a e-maily podle výsledku.
carrierScenarios.push({
  ...courseC,
  name: "kurz: zrušení termínu — karta vrácena přes ComGate, hotovost ručně, nezaplacená",
  fixture: async (a) => {
    const fx = await courseReservation(a, { capacity: 8 })
    const site = ok(await storeCall(medusa(), "POST", "/store/courses/reservations", booking(a, fx.term, { party_size: 1, email: `${a.prefix}-misto@kurz.test` })), "na místě").reservation_id
    await a.db.query("update course_reservation set payment_status = 'paid' where id = $1", [site])
    ok(await storeCall(medusa(), "POST", "/store/courses/reservations", booking(a, fx.term, { party_size: 1, email: `${a.prefix}-nezapl@kurz.test`, name: "Rs Nezaplatil" })), "nezaplacená")
    return { ...fx, site }
  },
  extraIds: ({ fx }) => ({ term: fx.term, reservation: fx.reservation, site: fx.site }),
  sortArrays: ["reservations", "paid_on_site", "manual_names"],
  action: ({ api, fx }) => api("POST", `/admin/courses/terms/${fx.term}/cancel`, {}),
  settle: 8000,
})
