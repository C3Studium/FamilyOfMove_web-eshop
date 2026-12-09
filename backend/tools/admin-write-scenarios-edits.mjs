// Scénáře pro `admin-write-check.mjs` — díl „edits“: úpravy objednávky zákazníkem s pohybem
// peněz (doplatek kartou přes mock ComGate + oznámení, dobírka a odběr, přidání a výměna,
// slevový kód, jiné poštovné), rezervace kurzů s platbou a doplatek, podání u ČP (mock nAPI)
// a Zásilkovna (mock).
//
// Přípravky (objednávky) jdou přes Store API Medusy; akce pak jednou Meduse (A), jednou Rustu
// (B) — Store API strany (`base`), u platby ještě „zaplaceno“ na mocku ComGate a ověřené
// oznámení `POST /hooks/payment/pp_comgate_comgate` na stranu. Srovnává se odpověď, celý
// rozdíl databáze a volání ven (ComGate, e-maily, PDF, ČP, Zásilkovna).

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const V = {
  // Krmítko (1960 Kč, bez skladu), Miska (890 Kč, sklad s backorderem), Přívěsek (1510 Kč, bez skladu).
  krmitko: "variant_01M915NG5R9RHN9EBJ0JG2TGKE",
  miska: "variant_01M915GZTP0Y01GFDBSARQKDGG",
  privesek: "variant_01M915NH47P5QMKCHA7PZTBYWW",
}
export const SO = { pickup: "so_01M915GZ3KPC0N2T89EE11HAMC", address: "so_01M915GZ8672EBHA5Y5CPZ6EE8" }
export const PP = { pickup: "pp_osobni-odber_pickup", dobirka: "pp_dobirka_ceska-posta", card: "pp_comgate_comgate" }
const MOCK_URL = process.env.AW_MOCK ?? "http://127.0.0.1:9362"

let lib
let pk
const libs = async () => {
  process.env.MEDUSA_URL ??= "http://localhost:9361"
  lib ??= await import("./orders-fixtures.mjs")
  pk ??= await lib.publishableKey(await lib.adminToken())
  return { lib, store: lib.client(pk) }
}

/** Store API strany (Medusa / Rust) — `{status, body, engine}` jako admin klient. */
export async function storeCall(base, method, p, body, token) {
  const { } = await libs()
  const h = { "x-publishable-api-key": pk }
  if (body !== undefined) h["content-type"] = "application/json"
  if (token) h.authorization = `Bearer ${token}`
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await r.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: r.status, body: json, engine: r.headers.get("x-engine") }
}

/** Karta přes mock ComGate: relace s údaji brány, „zaplaceno“ před dokončením košíku. */
const cardPayment = () => ({
  provider: PP.card,
  sessionData: { method: "CARD_CZ_CSOB_2", first_name: "Rs", last_name: "Edit", country_code: "cz", billing_city: "Praha", billing_street: "Na Příkopě 1", billing_postal_code: "11000", shipping_city: "Praha", shipping_street: "Na Příkopě 1", shipping_postal_code: "11000", delivery: "HOME_DELIVERY", lang: "cs" },
  afterSession: async (session) => {
    const trans = session?.data?.transId
    if (!trans) throw new Error("ComGate relace bez transId")
    await fetch(`${MOCK_URL}/__mock/comgate/${trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAID" }) })
  },
})

/** Objednávka (host) + token úpravy + položky (výrobky seřazené podle varianty). */
export async function editOrder(a, { pay = "card", shipping = SO.address, lines = [{ variant_id: V.krmitko, quantity: 1 }, { variant_id: V.miska, quantity: 2 }], promo } = {}) {
  const { lib: l, store } = await libs()
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  const payment = pay === "card" ? cardPayment() : { provider: pay === "pickup" ? PP.pickup : PP.dobirka }
  const id = await l.placeOrder(store, { email: `${a.prefix}@uprava.test`, region, lines, shipping, promo, ...payment })
  await sleep(1500)
  const token = (await store.get(`/store/orders/${id}/self-service`)).token
  const o = ok(await a.api("GET", `/admin/orders/${id}?fields=id,*items`), "order").order
  const items = o.items.filter((i) => i.variant_id && !i.metadata?.packaging_fee).sort((x, y) => x.variant_id.localeCompare(y.variant_id))
  return { order: id, token, items: items.map((i) => ({ id: i.id, variant_id: i.variant_id, quantity: i.quantity })) }
}

const edit = (base, fx, body) => storeCall(base, "POST", `/store/orders/${fx.order}/guest-edit`, { token: fx.token, ...body })
const item = (fx, variant) => fx.items.find((i) => i.variant_id === variant)

/** Zaplatí čekající doplatek úpravy: transakce relace → mock „PAID“ → oznámení na stranu. */
async function payPendingEdit(db, base, fx) {
  const { rows } = await db.query(
    `select ps.data->>'transId' as trans from payment_session ps join order_payment_collection opc on opc.payment_collection_id = ps.payment_collection_id
      where opc.order_id = $1 and ps.data ? 'order_change_id' and ps.deleted_at is null order by ps.created_at desc limit 1`,
    [fx.order],
  )
  const trans = rows[0]?.trans
  if (!trans) throw new Error("doplatek úpravy bez transakce ComGate")
  await fetch(`${MOCK_URL}/__mock/comgate/${trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAID" }) })
  const r = await fetch(`${base}/hooks/payment/pp_comgate_comgate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transId: trans }) })
  return { status: r.status, body: await r.json().catch(() => null), engine: r.headers.get("x-engine") }
}

const common = {
  area: "edits",
  fixtureSettle: 5000,
  settle: 5000,
  // Číslo objednávky (display_id) jde ze sekvence — u druhé strany o jedno víc; token odkazu
  // (HMAC id objednávky) a transakce mocku ComGate se u dvojčat liší.
  scrub: [/#[0-9]+/g, /\b20\d{6}\b/g, /token=[0-9a-f]{32}/g, /-[0-9A-HJKMNP-TV-Z]{26}\.pdf/g, /MOCK-\d{4}-[0-9A-Z]{4}/g, /Obj\. \d+/g, /objednávky \d+/g, /Kdy: \d{1,2}\. \d{1,2}\. \d{4} \d{1,2}:\d{2}/g],
  ignoreKeys: ["display_id", "order_display_id", "ordering", "confirmation_pdf_sha256", "external_id"],
  deltaTables: ["inventory_level"],
  ignoreIds: ["order_change_action"],
}

/** Doprava na adresu s poštovným zdarma od 2000 Kč (pravidlo `item_total`) — jen pro testy, založí se jednou. */
const FREE_FROM = 2000
async function freeShippingOption(a) {
  const name = "rs-edits — na adresu, zdarma od 2000 Kč"
  const list = ok(await a.api("GET", `/admin/shipping-options?q=${encodeURIComponent("rs-edits")}&limit=5&fields=id,name`), "options").shipping_options
  const found = list.find((o) => o.name === name)
  if (found) return found.id
  const r = ok(
    await a.api("POST", "/admin/shipping-options", {
      name,
      service_zone_id: "serzo_01M915GZ0W8BFHJARM17J8QCXQ",
      shipping_profile_id: "sp_01M915FVGZ7RVWQJASJRQ6NRE0",
      provider_id: "ceska-posta-fulfillment_balikovna",
      price_type: "flat",
      type: { label: "Česká pošta", description: "rs-edits", code: "cp-address" },
      data: { id: "cp-address", service_code: "DR" },
      prices: [
        { currency_code: "czk", amount: 150 },
        { currency_code: "czk", amount: 0, rules: [{ attribute: "item_total", operator: "gte", value: FREE_FROM }] },
      ],
      rules: [
        { attribute: "enabled_in_store", operator: "eq", value: "true" },
        { attribute: "is_return", operator: "eq", value: "false" },
      ],
    }),
    "shipping option",
  )
  return r.shipping_option.id
}

/** Slevový kód 10 % na položky (každá) — jen pro testy, založí se jednou. */
const PROMO = "RSEDITS10"
async function promoCode(a) {
  const list = ok(await a.api("GET", `/admin/promotions?q=${PROMO}&fields=id,code`), "promotions").promotions
  if (list.some((p) => p.code === PROMO)) return PROMO
  ok(
    await a.api("POST", "/admin/promotions", {
      code: PROMO,
      type: "standard",
      status: "active",
      is_automatic: false,
      application_method: { type: "percentage", target_type: "items", allocation: "each", max_quantity: 99, value: 10, currency_code: "czk", target_rules: [] },
      rules: [],
    }),
    "promotion",
  )
  return PROMO
}

/** Úklid po scénáři: testovací doprava a slevový kód pryč (jinak je vidí ostatní sady nad kopií DB). */
async function dropTestData({ api }) {
  const so = (await api("GET", "/admin/shipping-options?q=rs-edits&limit=20&fields=id,name")).body?.shipping_options ?? []
  for (const o of so.filter((o) => o.name.startsWith("rs-edits"))) await api("DELETE", `/admin/shipping-options/${o.id}`)
  const pr = (await api("GET", `/admin/promotions?q=${PROMO}&fields=id,code`)).body?.promotions ?? []
  for (const p of pr.filter((p) => p.code === PROMO)) await api("DELETE", `/admin/promotions/${p.id}`)
}

export const editScenarios = [
  // ── karta: doplatek přes ComGate ───────────────────────────────────────────────
  {
    ...common,
    name: "úprava: karta víc kusů → čeká na doplatek (ComGate)",
    fixture: (a) => editOrder(a),
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 2 }] }),
  },
  {
    ...common,
    name: "úprava: karta doplatek zaplacen (oznámení ComGate → potvrzení úpravy)",
    fixture: (a) => editOrder(a),
    action: async ({ base, fx, db }) => [
      await edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 2 }] }),
      await payPendingEdit(db, base, fx),
    ],
    settle: 7000,
  },
  // ── dobírka a odběr: uloží se hned, platba „při převzetí“ se obnoví ─────────────
  {
    ...common,
    name: "úprava: dobírka méně kusů",
    fixture: (a) => editOrder(a, { pay: "dobirka" }),
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.miska).id, quantity: 1 }] }),
  },
  {
    ...common,
    name: "úprava: dobírka víc kusů",
    fixture: (a) => editOrder(a, { pay: "dobirka" }),
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 3 }] }),
  },
  {
    ...common,
    name: "úprava: odběr méně kusů",
    fixture: (a) => editOrder(a, { pay: "pickup", shipping: SO.pickup }),
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.miska).id, quantity: 1 }] }),
  },
  {
    ...common,
    name: "úprava: odběr odebrání položky",
    fixture: (a) => editOrder(a, { pay: "pickup", shipping: SO.pickup }),
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "remove", item_id: item(fx, V.krmitko).id }] }),
  },
  // ── přidání a výměna ───────────────────────────────────────────────────────────
  {
    ...common,
    name: "úprava: náhled přidání výrobku",
    fixture: (a) => editOrder(a),
    action: ({ base, fx }) => edit(base, fx, { dry_run: true, actions: [{ type: "add", variant_id: V.privesek, quantity: 1 }] }),
  },
  {
    ...common,
    name: "úprava: dobírka přidat výrobek",
    fixture: (a) => editOrder(a, { pay: "dobirka" }),
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "add", variant_id: V.privesek, quantity: 2 }] }),
  },
  {
    ...common,
    name: "úprava: karta přidat výrobek a zaplatit",
    fixture: (a) => editOrder(a),
    action: async ({ base, fx, db }) => [
      await edit(base, fx, { actions: [{ type: "add", variant_id: V.privesek, quantity: 1 }] }),
      await payPendingEdit(db, base, fx),
    ],
    settle: 7000,
  },
  {
    ...common,
    name: "úprava: odběr výměna za jiný výrobek",
    fixture: (a) => editOrder(a, { pay: "pickup", shipping: SO.pickup }),
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "swap", item_id: item(fx, V.krmitko).id, variant_id: V.privesek }] }),
  },
  // ── jiné poštovné (zdarma od 2000 Kč) ──────────────────────────────────────────
  {
    ...common,
    name: "úprava: náhled — poštovné zdarma po přidání",
    fixture: async (a) => editOrder(a, { pay: "dobirka", shipping: await freeShippingOption(a), lines: [{ variant_id: V.krmitko, quantity: 1 }] }),
    cleanup: dropTestData,
    action: ({ base, fx }) => edit(base, fx, { dry_run: true, actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 2 }] }),
  },
  {
    ...common,
    name: "úprava: dobírka — poštovné zdarma po zvýšení počtu",
    fixture: async (a) => editOrder(a, { pay: "dobirka", shipping: await freeShippingOption(a), lines: [{ variant_id: V.krmitko, quantity: 1 }] }),
    cleanup: dropTestData,
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 2 }] }),
  },
  {
    ...common,
    name: "úprava: karta — poštovné zpátky po snížení (rozdíl k vrácení)",
    fixture: async (a) => editOrder(a, { shipping: await freeShippingOption(a), lines: [{ variant_id: V.krmitko, quantity: 2 }] }),
    cleanup: dropTestData,
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 1 }] }),
  },
  {
    ...common,
    name: "úprava: karta — poštovné zdarma, doplatek, pak zrušení rozpracované",
    fixture: async (a) => editOrder(a, { shipping: await freeShippingOption(a), lines: [{ variant_id: V.krmitko, quantity: 1 }] }),
    cleanup: dropTestData,
    action: async ({ base, fx }) => [
      await edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 2 }] }),
      await storeCall(base, "DELETE", `/store/orders/${fx.order}/guest-edit?token=${fx.token}`),
    ],
  },
  {
    ...common,
    name: "úprava: dobírka — náhled se změnou poštovného, pak uložení",
    fixture: async (a) => editOrder(a, { pay: "dobirka", shipping: await freeShippingOption(a), lines: [{ variant_id: V.krmitko, quantity: 1 }] }),
    cleanup: dropTestData,
    action: async ({ base, fx }) => {
      const act = { actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 2 }] }
      return [await edit(base, fx, { dry_run: true, ...act }), await edit(base, fx, act)]
    },
  },
  // ── zabalená objednávka: jen výměna ve stejné ceně ─────────────────────────────
  {
    ...common,
    name: "úprava: zabaleno — výměna za jinou cenu odmítnuta",
    fixture: async (a) => {
      const fx = await editOrder(a, { pay: "dobirka" })
      ok(await a.api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "shipping" }), "shipping")
      return fx
    },
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "swap", item_id: item(fx, V.krmitko).id, variant_id: V.privesek }] }),
  },
  // ── slevový kód ────────────────────────────────────────────────────────────────
  {
    ...common,
    name: "úprava: se slevovým kódem — náhled víc kusů",
    fixture: async (a) => editOrder(a, { pay: "dobirka", promo: await promoCode(a) }),
    cleanup: dropTestData,
    action: ({ base, fx }) => edit(base, fx, { dry_run: true, actions: [{ type: "set_quantity", item_id: item(fx, V.krmitko).id, quantity: 2 }] }),
  },
  {
    ...common,
    name: "úprava: se slevovým kódem — dobírka méně kusů",
    fixture: async (a) => editOrder(a, { pay: "dobirka", promo: await promoCode(a) }),
    cleanup: dropTestData,
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "set_quantity", item_id: item(fx, V.miska).id, quantity: 1 }] }),
  },
  {
    ...common,
    name: "úprava: se slevovým kódem — dobírka přidat výrobek",
    fixture: async (a) => editOrder(a, { pay: "dobirka", promo: await promoCode(a) }),
    cleanup: dropTestData,
    action: ({ base, fx }) => edit(base, fx, { actions: [{ type: "add", variant_id: V.privesek, quantity: 1 }] }),
  },
]

// ── kurzy: rezervace s platbou ─────────────────────────────────────────────────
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
/** Termín kurzu za `days` dní (vlastní pro každou stranu, kapacita `capacity`). */
async function courseTerm(a, { days = 10, capacity = 6, child = null } = {}) {
  const id = ulid()
  await a.db.query(
    `insert into course_term (id, title, location, starts_at, duration_minutes, capacity, price_single, raw_price_single, price_child, raw_price_child, status)
     values ($1, $2, 'Ateliér (rs-edits)', now() + ($3 || ' days')::interval, 150, $4, 900, '{"value":"900","precision":20}', $5, $6, 'published')`,
    [id, `Kurz ${a.prefix}`, String(days), capacity, child, child === null ? null : JSON.stringify({ value: String(child), precision: 20 })],
  )
  return id
}
const booking = (a, term, extra = {}) => ({
  term_id: term,
  name: "Rs Kurzistka",
  email: `${a.prefix}@kurz.test`,
  phone: "+420777000999",
  party_size: 2,
  payment_method: "on_site",
  terms_accepted: true,
  exception_ack: true,
  photo_consent: true,
  terms_version: "2026-11-03",
  client_accepted_at: "2026-12-05T10:00:00.000Z",
  ...extra,
})
const courseCommon = {
  ...common,
  fixtureSettle: 500,
  scrub: [...common.scrub, /\b[0-9a-f]{32}\b/g, /Kurz aw3[ab][0-9a-z]+/g, /pozvanka-[0-9a-f]{8}/g, /\b\d{1,2}\. \d{1,2}\. \d{4} \d{2}:\d{2}\b/g],
  // Rezervace a termín mají holé ULID — id rezervace z odpovědi jako zástupce.
  extraIds: ({ fx }) => ({ term: fx.term, reservation: fx.reservation }),
}
const reserve = (base, body) => storeCall(base, "POST", "/store/courses/reservations", body)

editScenarios.push(
  { ...courseCommon, name: "kurz: rezervace na místě (potvrzení s pozvánkou)", fixture: async (a) => ({ term: await courseTerm(a) }), action: ({ base, fx, prefix }) => reserve(base, booking({ prefix }, fx.term)) },
  { ...courseCommon, name: "kurz: rezervace s dětmi", fixture: async (a) => ({ term: await courseTerm(a, { child: 500 }) }), action: ({ base, fx, prefix }) => reserve(base, booking({ prefix }, fx.term, { party_size: 3, children: 5 })) },
  { ...courseCommon, name: "kurz: rezervace online → platební odkaz", fixture: async (a) => ({ term: await courseTerm(a) }), action: ({ base, fx, prefix }) => reserve(base, booking({ prefix }, fx.term, { payment_method: "online" })) },
  {
    ...courseCommon,
    name: "kurz: rezervace online zaplacena (oznámení ComGate)",
    fixture: async (a) => ({ term: await courseTerm(a) }),
    action: async ({ base, fx, prefix, db }) => {
      const r = await reserve(base, booking({ prefix }, fx.term, { payment_method: "online" }))
      const { rows } = await db.query("select ps.data->>'transId' as trans from course_reservation cr join payment_session ps on ps.id = cr.payment_session_id where cr.id = $1", [r.body.reservation_id])
      await fetch(`${MOCK_URL}/__mock/comgate/${rows[0].trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAID" }) })
      const h = await fetch(`${base}/hooks/payment/pp_comgate_comgate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transId: rows[0].trans }) })
      return [r, { status: h.status, body: await h.json().catch(() => null), engine: h.headers.get("x-engine") }]
    },
    settle: 8000,
  },
  { ...courseCommon, name: "kurz: plný termín", fixture: async (a) => ({ term: await courseTerm(a, { capacity: 1 }) }), action: ({ base, fx, prefix }) => reserve(base, booking({ prefix }, fx.term)) },
  { ...courseCommon, name: "kurz: bez souhlasu s OP / s výjimkou / neplatný e-mail", fixture: async (a) => ({ term: await courseTerm(a) }), action: async ({ base, fx, prefix }) => [
    await reserve(base, booking({ prefix }, fx.term, { terms_accepted: false })),
    await reserve(base, booking({ prefix }, fx.term, { exception_ack: undefined })),
    await reserve(base, booking({ prefix }, fx.term, { email: "nic" })),
    await reserve(base, booking({ prefix }, fx.term, { name: "R" })),
    await reserve(base, booking({ prefix }, fx.term, { term_id: "neni" })),
    await reserve(base, booking({ prefix }, fx.term, { website: "bot" })),
  ] },
)

/** Token rezervace (`lib/course-reservation-link.ts`): HMAC tajemstvím backendu (JWT_SECRET). */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
const backendEnv = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../backend/.env"), "utf8")
const envOf = (k) => backendEnv.split(/\r?\n/).find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1).replace(/^"(.*)"$/, "$1")
const reservationToken = (id) => crypto.createHmac("sha256", envOf("JWT_SECRET") || envOf("COOKIE_SECRET") || "").update(`course-reservation:${id}`).digest("hex").slice(0, 32)

/** Rezervace čekající na volbu platby (schválená žádost o místo). */
async function pendingChoice(a) {
  const term = await courseTerm(a)
  const id = ulid()
  await a.db.query(
    `insert into course_reservation (id, term_id, name, email, phone, party_size, pricing_tier, total_price, raw_total_price, payment_method, payment_status, amount_due, raw_amount_due, status, source, payment_choice_pending)
     values ($1, $2, 'Rs Výjimka', $3, '+420777000888', 2, 'single', 1800, '{"value":"1800","precision":20}', 'on_site', 'on_site', 1800, '{"value":"1800","precision":20}', 'active', 'web', true)`,
    [id, term, `${a.prefix}@kurz.test`],
  )
  return { term, reservation: id, token: reservationToken(id) }
}
const confirmBody = (extra = {}) => ({ payment_method: "on_site", terms_accepted: true, photo_consent: false, terms_version: "2026-11-03", ...extra })
const confirmCall = (base, fx, body, token = fx.token) => storeCall(base, "POST", `/store/courses/reservations/${fx.reservation}/confirm?token=${token}`, body)

editScenarios.push(
  { ...courseCommon, name: "kurz: potvrzení výjimky — na místě", fixture: pendingChoice, action: ({ base, fx }) => confirmCall(base, fx, confirmBody()) },
  { ...courseCommon, name: "kurz: potvrzení výjimky — online", fixture: pendingChoice, action: ({ base, fx }) => confirmCall(base, fx, confirmBody({ payment_method: "online" })) },
  {
    ...courseCommon,
    name: "kurz: potvrzení výjimky — chyby (token, souhlas, už potvrzená)",
    fixture: pendingChoice,
    action: async ({ base, fx }) => [
      await confirmCall(base, fx, confirmBody(), "0".repeat(32)),
      await confirmCall(base, fx, confirmBody({ terms_accepted: false })),
      await confirmCall(base, fx, confirmBody({ payment_method: "x" })),
      await confirmCall(base, fx, confirmBody()),
      await confirmCall(base, fx, confirmBody()),
    ],
  },
  {
    ...courseCommon,
    name: "kurz: zaplatit znovu (živý odkaz, po zrušení platby nový)",
    fixture: async (a) => {
      const term = await courseTerm(a)
      const r = await reserve(process.env.MEDUSA_URL ?? "http://localhost:9361", booking(a, term, { payment_method: "online" }))
      return { term, reservation: r.body.reservation_id, token: reservationToken(r.body.reservation_id) }
    },
    action: async ({ base, fx, db }) => {
      const pay = () => storeCall(base, "POST", `/store/courses/reservations/${fx.reservation}/pay?token=${fx.token}`, {})
      const first = await pay()
      const { rows } = await db.query("select ps.data->>'transId' as trans from course_reservation cr join payment_session ps on ps.id = cr.payment_session_id where cr.id = $1", [fx.reservation])
      await fetch(`${MOCK_URL}/__mock/comgate/${rows[0].trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "CANCELLED" }) })
      return [first, await pay(), await storeCall(base, "POST", `/store/courses/reservations/${fx.reservation}/pay?token=bad`, {})]
    },
  },
)
