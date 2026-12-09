// Testovací objednávky pro srovnání Medusa ↔ Rust (díl 7 „objednávky zákazníka").
//
//   node backend-rs/tools/orders-fixtures.mjs            # založí, když chybí (stav v backend-rs/target/)
//   node backend-rs/tools/orders-fixtures.mjs --fresh    # založí znovu
//
// Všechno jde přes Store API Medusy (:9000) stejnou cestou jako obchod (košík → položky →
// adresa → doprava → platební relace → dokončení). Platby jen přes systémové / lokální
// poskytovatele (pp_system_default, pp_osobni-odber_pickup) — žádná skutečná platba, ComGate,
// iDoklad ani Česká pošta (lokální .env je nemá). E-maily jdou do služby obchodu (dry run).
//
// Založí: dva registrované zákazníky (A, B), hosta, objednávku A (běžné zboží ×3, ČP na adresu),
// objednávku hosta (osobní odběr), zakázku A (záloha), poukaz B (elektronický, bez dopravy),
// objednávku hosta s uplatněným dárkovým poukazem (sleva → adjustments), rezervace kurzu
// (A přihlášená, host). Prefix e-mailů `rs-orders+<čas>-…@localhost.test`.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
export const STATE_FILE = path.resolve(here, "../target/orders-fixtures.json")
const A = process.env.MEDUSA_URL || "http://localhost:9000"

const log = (...a) => console.log("[fixtures]", ...a)

export async function adminToken() {
  const r = await fetch(`${A}/auth/user/emailpass`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@localhost.test", password: "local-admin-123" }),
  })
  return (await r.json()).token
}

export async function publishableKey(admin) {
  const keys = (await (await fetch(`${A}/admin/api-keys?type=publishable`, { headers: { authorization: `Bearer ${admin}` } })).json())
    .api_keys
  return (keys.find((k) => k.title === "Webshop") ?? keys[0]).token
}

export function client(pk) {
  const call = async (method, p, body, token) => {
    const h = { "x-publishable-api-key": pk }
    if (body !== undefined) h["content-type"] = "application/json"
    if (token) h.authorization = `Bearer ${token}`
    const r = await fetch(A + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = text
    }
    if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${text.slice(0, 400)}`)
    return json
  }
  return { get: (p, t) => call("GET", p, undefined, t), post: (p, b, t) => call("POST", p, b ?? {}, t), del: (p, t) => call("DELETE", p, undefined, t) }
}

const ADDRESS = {
  first_name: "Testovací",
  last_name: "Zákazník",
  address_1: "Testovací 12",
  address_2: "",
  company: "",
  postal_code: "100 00",
  city: "Praha",
  country_code: "cz",
  province: "",
  phone: "+420777000111",
}

const VERSION = "2026-11-03"
const consent = (mto) => ({
  terms_version: VERSION,
  terms_accepted_at: new Date().toISOString(),
  withdrawal_info_version: VERSION,
  privacy_version: VERSION,
  made_to_order_ack_at: mto ? new Date().toISOString() : "",
  made_to_order_ack_version: mto ? VERSION : "",
})

async function register(store, email) {
  const reg = await (
    await fetch(`${A}/auth/customer/emailpass/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "secret123" }),
    })
  ).json()
  await store.post("/store/customers", { email, first_name: "Rs", last_name: email.includes("-a@") ? "Áčková" : "Béčková" }, reg.token)
  const login = await (
    await fetch(`${A}/auth/customer/emailpass`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "secret123" }),
    })
  ).json()
  return login.token
}

/** Jedna objednávka přes košík. `lines` = [{variant_id, quantity, metadata}] */
export async function placeOrder(store, { token, email, region, lines, shipping, provider, madeToOrder = false, promo, metadata, sessionData, afterSession }) {
  const { cart } = await store.post("/store/carts", { region_id: region }, token)
  const cartId = cart.id
  for (const l of lines) {
    await store.post(`/store/carts/${cartId}/line-items-custom`, { variant_id: l.variant_id, quantity: l.quantity, metadata: l.metadata ?? {} }, token)
  }
  await store.post(`/store/carts/${cartId}`, { email, shipping_address: ADDRESS, billing_address: ADDRESS, ...(metadata ? { metadata } : {}) }, token)
  if (madeToOrder) {
    const { cart: c } = await store.get(`/store/carts/${cartId}?fields=*items`, token)
    for (const line of c.items) {
      if (lines.find((l) => l.variant_id === line.variant_id)?.metadata?.made_to_order) {
        await store.post(
          `/store/carts/${cartId}/line-items/${line.id}`,
          { quantity: line.quantity, metadata: { made_to_order: { specification: "Květináč 30 cm, zelená glazura (rs-orders)", note: "Bez fotky." } } },
          token
        )
      }
    }
  }
  if (promo) {
    await store.post(`/store/carts/${cartId}/promotions`, { promo_codes: [promo] }, token)
  }
  if (shipping) {
    const { shipping_options } = await store.get(`/store/shipping-options?cart_id=${cartId}`, token)
    const option = shipping_options.find((o) => o.id === shipping)
    if (!option) throw new Error(`doprava ${shipping} není v nabídce: ${shipping_options.map((o) => o.id).join(", ")}`)
    await store.post(`/store/carts/${cartId}/shipping-methods`, { option_id: option.id }, token)
  }
  let collectionId
  if (madeToOrder) {
    await store.post(`/store/carts/${cartId}`, { metadata: consent(true) }, token)
    await store.post(`/store/carts/${cartId}/production-payment-mode`, { mode: "deposit" }, token)
    const r = await store.post(`/store/carts/${cartId}/made-to-order-payment`, {}, token)
    collectionId = (r.payment ?? r).payment_collection_id
  }
  if (!collectionId) {
    const { cart: c } = await store.get(`/store/carts/${cartId}?fields=+payment_collection.id`, token)
    collectionId = c.payment_collection?.id
  }
  if (!collectionId) {
    collectionId = (await store.post("/store/payment-collections", { cart_id: cartId }, token)).payment_collection.id
  }
  const pc = await store.post(`/store/payment-collections/${collectionId}/payment-sessions`, { provider_id: provider, ...(sessionData ? { data: { cart_id: cartId, email, ...sessionData } } : {}) }, token)
  // Karta přes mock ComGate: volající „zaplatí“ (`/__mock/comgate/<transId>`) před dokončením.
  if (afterSession) await afterSession((pc.payment_collection?.payment_sessions ?? []).find((s) => s.provider_id === provider))
  if (!madeToOrder) await store.post(`/store/carts/${cartId}`, { metadata: { ...(metadata ?? {}), ...consent(false) } }, token)
  const done = await store.post(`/store/carts/${cartId}/complete`, {}, token)
  if (done.type !== "order") throw new Error(`košík se nedokončil: ${JSON.stringify(done).slice(0, 400)}`)
  return done.order.id
}

async function giftVoucherCode(admin, value) {
  const r = await fetch(`${A}/admin/gift-vouchers`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${admin}` },
    body: JSON.stringify({ kind: "physical", value, buyer_name: "rs-orders", payment: "cash", paid: true, send: false }),
  })
  const { gift_voucher } = await r.json()
  return gift_voucher?.code
}

export async function createFixtures() {
  const admin = await adminToken()
  const pk = await publishableKey(admin)
  const store = client(pk)
  const stamp = Date.now()
  const mail = (who) => `rs-orders+${stamp}-${who}@localhost.test`
  const { regions } = await store.get("/store/regions?fields=id,currency_code")
  const cz = regions.find((r) => r.currency_code === "czk").id

  const tokenA = await register(store, mail("a"))
  const tokenB = await register(store, mail("b"))
  log("zákazníci A, B")

  const V = {
    regular1: "variant_01M915NG5R9RHN9EBJ0JG2TGKE", // zk-vyrobek-001 (bez skladu)
    regular2: "variant_01M915GZTP0Y01GFDBSARQKDGG", // ukazka-miska-zahrada (sklad, backorder)
    regular3: "variant_01M915NH47P5QMKCHA7PZTBYWW", // zk-vyrobek-004
    mto: "variant_01M915H0KJCKSVSKWX589638SJ", // ukazka-kvetinac-na-zakazku (výrobní profil)
    voucher: "variant_01M915H1AATEQCV62SAM4EQRA9", // ukazka-darkovy-poukaz-1000
  }
  const SO = { pickup: "so_01M915GZ3KPC0N2T89EE11HAMC", address: "so_01M915GZ8672EBHA5Y5CPZ6EE8" }

  const orders = {}
  orders.customerA = await placeOrder(store, {
    token: tokenA,
    email: mail("a"),
    region: cz,
    lines: [
      { variant_id: V.regular1, quantity: 2 },
      { variant_id: V.regular2, quantity: 1 },
    ],
    shipping: SO.address,
    provider: "pp_dobirka_ceska-posta",
  })
  log("objednávka A", orders.customerA)
  orders.guest = await placeOrder(store, {
    email: mail("guest"),
    region: cz,
    lines: [{ variant_id: V.regular3, quantity: 1 }],
    shipping: SO.pickup,
    provider: "pp_osobni-odber_pickup",
  })
  log("objednávka hosta", orders.guest)
  try {
    // Záloha zakázky jde jen kartou (ComGate tu není) → celé zaplatí dárkový poukaz
    // a na nulovou částku projde systémový poskytovatel.
    orders.madeToOrderA = await placeOrder(store, {
      token: tokenA,
      email: mail("a"),
      region: cz,
      lines: [{ variant_id: V.mto, quantity: 1, metadata: { made_to_order: { specification: "" } } }],
      shipping: SO.pickup,
      provider: "pp_system_default",
      madeToOrder: true,
      promo: await giftVoucherCode(admin, 5000),
    })
    log("zakázka A", orders.madeToOrderA)
  } catch (e) {
    log("zakázka se nepovedla:", e.message)
  }
  try {
    orders.voucherB = await placeOrder(store, {
      token: tokenB,
      email: mail("b"),
      region: cz,
      lines: [
        {
          variant_id: V.voucher,
          quantity: 1,
          metadata: { gift_voucher_kind: "physical", gift_voucher_recipient_name: "Jana" },
        },
      ],
      shipping: SO.pickup,
      provider: "pp_osobni-odber_pickup",
    })
    log("poukaz B", orders.voucherB)
  } catch (e) {
    log("poukaz se nepovedl:", e.message)
  }
  // Uplatněný dárkový poukaz → sleva na řádcích (adjustments) a promotions.
  try {
    const r = await fetch(`${A}/admin/gift-vouchers`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${admin}` },
      body: JSON.stringify({ kind: "physical", value: 500, buyer_name: "rs-orders", payment: "cash", paid: true, send: false }),
    })
    const { gift_voucher } = await r.json()
    orders.promoGuest = await placeOrder(store, {
      email: mail("guest2"),
      region: cz,
      lines: [
        { variant_id: V.regular1, quantity: 3 },
        { variant_id: V.regular3, quantity: 1 },
      ],
      shipping: SO.address,
      provider: "pp_dobirka_ceska-posta",
      promo: gift_voucher?.code,
    })
    log("host s poukazem", orders.promoGuest)
  } catch (e) {
    log("objednávka s poukazem se nepovedla:", e.message)
  }

  // Kurzy: rezervace přihlášené A a hosta (platba na místě).
  const courses = {}
  try {
    const { terms } = await store.get("/store/courses/terms")
    const term = terms[0]
    if (term) {
      const body = (email, name) => ({
        term_id: term.id,
        name,
        email,
        phone: "+420777000222",
        party_size: 1,
        payment_method: "on_site",
        website: "",
        terms_accepted: true,
        exception_ack: true,
        photo_consent: false,
        terms_version: VERSION,
        client_accepted_at: new Date().toISOString(),
      })
      const ra = await store.post("/store/courses/reservations", body(mail("a"), "Rs Áčková"), tokenA)
      courses.reservationA = ra.reservation_id ?? ra.reservation?.id
      const rg = await store.post("/store/courses/reservations", body(mail("guest"), "Rs Host"))
      courses.reservationGuest = rg.reservation_id ?? rg.reservation?.id
      courses.term = term.id
      log("rezervace kurzu", courses)
    }
  } catch (e) {
    log("rezervace kurzu se nepovedla:", e.message)
  }

  const state = { stamp, emails: { a: mail("a"), b: mail("b"), guest: mail("guest"), guest2: mail("guest2") }, orders, courses, created_at: new Date().toISOString() }
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
  return state
}

/** Přihlášení zákazníků z fixtures (tokeny platí 30 dní, ale bereme čerstvé). */
export async function loginTokens(state) {
  const login = async (email) =>
    (
      await (
        await fetch(`${A}/auth/customer/emailpass`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password: "secret123" }),
        })
      ).json()
    ).token
  return { a: await login(state.emails.a), b: await login(state.emails.b) }
}

/**
 * Doplňky pro čtecí routy (jednou na stav): deník zakázky (zápis majitelky viditelný /
 * skrytý, zápis zákazníka), reklamace hosta, rezervace kurzu hosta s e-mailem účtu A.
 */
async function ensureExtras(state) {
  if (state.extras) return state
  const admin = await adminToken()
  const pk = await publishableKey(admin)
  const store = client(pk)
  const extras = {}
  const adminPost = async (p, body) => {
    const r = await fetch(`${A}${p}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${admin}` },
      body: JSON.stringify(body),
    })
    const text = await r.text()
    if (!r.ok) throw new Error(`${p} → ${r.status} ${text.slice(0, 300)}`)
    return JSON.parse(text)
  }
  const mto = state.orders.madeToOrderA
  if (mto) {
    try {
      const doc = `${A}/admin/soubory?klic=${encodeURIComponent(`orders/${mto}/potvrzeni-objednavky.pdf`)}`
      await adminPost(`/admin/made-to-order/orders/${mto}/notes`, { text: "Glazura je nanesená (rs-orders).", image_url: doc, visible_to_customer: true })
      await adminPost(`/admin/made-to-order/orders/${mto}/notes`, { text: "Interní poznámka (rs-orders).", visible_to_customer: false })
      await store.post(`/store/made-to-order/${mto}/notes`, { text: "Prosím o zelenější odstín (rs-orders)." })
      extras.notes = true
      log("deník zakázky")
    } catch (e) {
      log("deník zakázky se nepovedl:", e.message)
    }
  }
  try {
    const token = (await store.get(`/store/orders/${state.orders.guest}/self-service`)).token
    const { order } = await store.get(`/store/orders/${state.orders.guest}?fields=id,*items`)
    const line = order.items.find((i) => i.variant_id)
    const r = await store.post(`/store/orders/${state.orders.guest}/claims`, {
      token,
      kind: "reklamace",
      reason: "Prasklá glazura (rs-orders).",
      requested_resolution: "refund",
      items: [{ id: line.id, quantity: 1 }],
      damage_cause: null,
      refund_account: "19-2000145399/0800",
    })
    extras.claim = r.id
    log("reklamace hosta", r.id)
  } catch (e) {
    log("reklamace se nepovedla:", e.message)
  }
  try {
    const term = state.courses?.term
    if (term) {
      const r = await store.post("/store/courses/reservations", {
        term_id: term,
        name: "Rs Host s e-mailem A",
        email: state.emails.a,
        phone: "+420777000333",
        party_size: 2,
        payment_method: "on_site",
        website: "",
        terms_accepted: true,
        exception_ack: true,
        photo_consent: false,
        terms_version: VERSION,
        client_accepted_at: new Date().toISOString(),
      })
      extras.reservationGuestWithAEmail = r.reservation_id ?? r.reservation?.id
      log("rezervace hosta s e-mailem A", extras.reservationGuestWithAEmail)
    }
  } catch (e) {
    log("rezervace s e-mailem A se nepovedla:", e.message)
  }
  state.extras = extras
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
  return state
}

/**
 * Další stavy objednávek: poukaz B zaplacený, vyexpedovaný a předaný (doručeno),
 * nová objednávka hosta zrušená adminem (stav `canceled`, zrušená platba).
 */
async function ensureStates(state) {
  if (state.states) return state
  const admin = await adminToken()
  const pk = await publishableKey(admin)
  const store = client(pk)
  const h = { authorization: `Bearer ${admin}`, "content-type": "application/json" }
  const api = async (method, p, body) => {
    const r = await fetch(`${A}${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${text.slice(0, 300)}`)
    return JSON.parse(text)
  }
  const states = {}
  const id = state.orders.voucherB
  if (id) {
    try {
      const { order } = await api("GET", `/admin/orders/${id}?fields=id,*items,*payment_collections.payments`)
      for (const pc of order.payment_collections) for (const p of pc.payments) if (!p.captured_at) await api("POST", `/admin/payments/${p.id}/capture`, {})
      const items = order.items.filter((i) => i.variant_id).map((i) => ({ id: i.id, quantity: i.quantity }))
      const { order: after } = await api("POST", `/admin/orders/${id}/fulfillments`, { items })
      const { order: withFul } = await api("GET", `/admin/orders/${id}?fields=id,*fulfillments`)
      const ful = withFul.fulfillments.find((f) => !f.canceled_at)
      await api("POST", `/admin/orders/${id}/fulfillments/${ful.id}/mark-as-delivered`, {})
      states.delivered = id
      log("poukaz B vyzvednut (doručeno)", after?.id)
    } catch (e) {
      log("doručení poukazu B se nepovedlo:", e.message)
    }
  }
  try {
    const canceled = await placeOrder(store, {
      email: `rs-orders+${state.stamp}-guest3@localhost.test`,
      region: (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id,
      lines: [{ variant_id: "variant_01M915NG5R9RHN9EBJ0JG2TGKE", quantity: 1 }],
      shipping: "so_01M915GZ3KPC0N2T89EE11HAMC",
      provider: "pp_osobni-odber_pickup",
    })
    await api("POST", `/admin/orders/${canceled}/cancel`, {})
    state.orders.canceledGuest = canceled
    states.canceled = canceled
    log("zrušená objednávka hosta", canceled)
  } catch (e) {
    log("zrušení objednávky se nepovedlo:", e.message)
  }
  state.states = states
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
  return state
}

export async function loadFixtures({ fresh = false } = {}) {
  const state = !fresh && fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : await createFixtures()
  return ensureStates(await ensureExtras(state))
}

/**
 * Úklid přes admin API Medusy: zruší nezaplacené testovací objednávky a měkce smaže
 * testovací zákazníky (`rs-orders+…`). `keepCurrent` = data z aktuálního stavu nechá
 * (srovnávací sada je potřebuje); bez něj uklidí vše a smaže soubor stavu.
 * Zaplacené objednávky (vyzvednutý poukaz, odběr) Medusa bez vrácení peněz zrušit
 * nedovolí — zůstanou s prefixem v e-mailu, `--fresh` je nepoužívá.
 */
export async function cleanup({ keepCurrent = true } = {}) {
  const admin = await adminToken()
  const h = { authorization: `Bearer ${admin}`, "content-type": "application/json" }
  const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : null
  const keep = keepCurrent && state ? `rs-orders+${state.stamp}-` : null
  const { orders } = await (await fetch(`${A}/admin/orders?q=rs-orders%2B&limit=200&fields=id,email,status`, { headers: h })).json()
  for (const o of orders ?? []) {
    if (!String(o.email).startsWith("rs-orders+") || (keep && o.email.startsWith(keep)) || o.status === "canceled") continue
    const r = await fetch(`${A}/admin/orders/${o.id}/cancel`, { method: "POST", headers: h, body: "{}" })
    log(`zrušení ${o.id} → ${r.status}`)
  }
  const { customers } = await (await fetch(`${A}/admin/customers?q=rs-orders&limit=200&fields=id,email`, { headers: h })).json()
  for (const c of customers ?? []) {
    if (!String(c.email).startsWith("rs-orders+") || (keep && c.email.startsWith(keep))) continue
    const r = await fetch(`${A}/admin/customers/${c.id}`, { method: "DELETE", headers: h })
    log(`zákazník ${c.email} → ${r.status}`)
  }
  if (!keepCurrent && state) fs.rmSync(STATE_FILE)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--cleanup")) {
    await cleanup({ keepCurrent: !process.argv.includes("--all") })
  } else {
    const state = await loadFixtures({ fresh: process.argv.includes("--fresh") })
    console.log(JSON.stringify(state, null, 2))
  }
}
