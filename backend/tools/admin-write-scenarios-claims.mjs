// Scénáře pro `admin-write-check.mjs` — peníze reklamací a zrušení (díl „claims“):
// zrušení objednávky se zachycenou platbou nebo s dárkovým poukazem, rozhodnutí žádostí
// (`return-requests/:id/*`), vrácení peněz k žádosti s dobropisem iDokladu a protokolem,
// zrušení zakázky.
//
// Přípravky (objednávky, žádosti) jdou přes Store API Medusy; akce pak jednou Meduse (A),
// jednou Rustu (B). Karta jde přes mock ComGate (`AW_MOCK`, výchozí :9342).

import { SO, PP } from "./admin-write-scenarios-fulfil.mjs"

const MOCK_URL = process.env.AW_MOCK ?? "http://127.0.0.1:9342"
const V1 = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"
const V2 = "variant_01M915GZTP0Y01GFDBSARQKDGG"

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

/** Karta přes mock ComGate: relace s údaji brány, „zaplaceno“ před dokončením košíku. */
export const CARD = {
  provider: "pp_comgate_comgate",
  sessionData: { method: "CARD_CZ_CSOB_2", first_name: "Rs", last_name: "Cl", country_code: "cz", billing_city: "Praha", billing_street: "Na Příkopě 1", billing_postal_code: "11000", shipping_city: "Praha", shipping_street: "Na Příkopě 1", shipping_postal_code: "11000", delivery: "HOME_DELIVERY", lang: "cs" },
  afterSession: async (session) => {
    const trans = session?.data?.transId
    if (!trans) throw new Error("ComGate relace bez transId")
    await fetch(`${MOCK_URL}/__mock/comgate/${trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAID" }) })
  },
}

let ordersLib
/** Objednávka přes Store API Medusy (i karta: `sessionData` + `afterSession`). */
export async function placeOrder({ prefix }, { shipping = SO.address, provider = PP.dobirka, lines = [{ variant_id: V1, quantity: 2 }, { variant_id: V2, quantity: 1 }], ...rest } = {}) {
  process.env.MEDUSA_URL ??= "http://localhost:9341"
  ordersLib ??= await import("./orders-fixtures.mjs")
  const admin = await ordersLib.adminToken()
  const store = ordersLib.client(await ordersLib.publishableKey(admin))
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  return ordersLib.placeOrder(store, { email: `${prefix}@objednavka.test`, region, lines, shipping, provider, ...rest })
}

/** Objednávka + platba (první platba první kolekce) a položky. */
export async function orderOf(a, opts) {
  const id = await placeOrder(a, opts)
  const o = ok(await a.api("GET", `/admin/orders/${id}?fields=id,total,display_id,*items,*payment_collections.payments,*payment_collections.payments.captures`), "order").order
  return { order: id, total: o.total, display_id: o.display_id, items: o.items.filter((i) => i.variant_id).sort((x, y) => x.variant_id.localeCompare(y.variant_id)).map((i) => ({ id: i.id, quantity: i.quantity })), payment: o.payment_collections[0]?.payments[0]?.id, captured: Boolean(o.payment_collections[0]?.payments[0]?.captured_at) }
}

/** Zachycená objednávka: karta (zachycená pokladnou) nebo dobírka zachycená v adminu. */
export async function capturedOrder(a, { card = true, lines } = {}) {
  const fx = await orderOf(a, { ...(card ? { shipping: SO.address, ...CARD } : { shipping: SO.address, provider: PP.dobirka }), ...(lines ? { lines } : {}) })
  if (!fx.captured) ok(await a.api("POST", `/admin/payments/${fx.payment}/capture`, {}), "capture")
  return fx
}

/** Stopa vrácení mimo Medusu (`metadata.refund_history`) — ruční převod zapsaný modulem. */
async function manualHistory(a, fx, amount) {
  const entry = { amount, currency_code: "czk", reason: "return:odstoupeni", method: "manual", refunded_at: new Date().toISOString(), note: "převod (rs-claims)" }
  await a.db.query(`update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('refund_history', coalesce(metadata->'refund_history', '[]'::jsonb) || $2::jsonb) where id = $1`, [fx.order, JSON.stringify([entry])])
}

export const common = {
  area: "claims",
  fixtureSettle: 6000,
  // Číslo objednávky (display_id) jde ze sekvence — u druhé strany o jedno víc. Token odkazu
  // (HMAC id objednávky) se u dvojčat liší.
  scrub: [/#[0-9]+/g, /\b20\d{6}\b/g, /token=[0-9a-f]{32}/g, /-[0-9A-HJKMNP-TV-Z]{26}\.pdf/g, /Kdy: \d{1,2}\. \d{1,2}\. \d{4} \d{1,2}:\d{2}/g, /\bMOCK-\d{4}-[0-9A-Z]{4}\b/g, /\bref_[0-9A-HJKMNP-TV-Z]{26}\b/g],
  // `confirmation_pdf_*`: souběžné subscribery `order.placed` v Meduse jeden zápis metadat
  // ztratí (u každé objednávky jiný, viz README „Pasti fulfil2“) — šum přípravku.
  ignoreKeys: ["display_id", "ordering", "confirmation_pdf_sha256", "confirmation_pdf_key", "confirmation_pdf_url", "confirmation_pdf_at", "external_id", "VariableSymbol", "OrderNumber"],
  deltaTables: ["inventory_level"],
  ignoreIds: ["order_change_action"],
}

export const claimsScenarios = [
  // ── zrušení objednávky se zachycenou platbou (cancelOrderWorkflow) ────────────────
  {
    ...common,
    // Cesta bez id (`:id`) = stejný klíč alarmu u obou stran: druhá ho už jen sloučí.
    ignoreTables: ["notification"],
    name: "zrušit: zachycená karta, nic nevráceno (pojistka → 400)",
    fixture: (a) => capturedOrder(a),
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/cancel`, {}),
  },
  {
    ...common,
    name: "zrušit: zachycená karta, vráceno ručně (ComGate vrátí celé, jedna dobropisová řádka)",
    fixture: async (a) => {
      const fx = await capturedOrder(a)
      await manualHistory(a, fx, fx.total)
      return fx
    },
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/cancel`, {}),
  },
  {
    ...common,
    name: "zrušit: karta zčásti vrácená v adminu, zbytek ručně (vrátí zbytek)",
    fixture: async (a) => {
      const fx = await capturedOrder(a)
      ok(await a.api("POST", `/admin/payments/${fx.payment}/refund`, { amount: 50, note: "sleva" }), "refund")
      await manualHistory(a, fx, fx.total - 50)
      return fx
    },
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/cancel`, {}),
  },
  {
    ...common,
    name: "zrušit: dobírka zachycená, vráceno ručně (značka u dobírky)",
    fixture: async (a) => {
      const fx = await capturedOrder(a, { card: false })
      await manualHistory(a, fx, fx.total)
      return fx
    },
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/cancel`, {}),
  },
  {
    ...common,
    name: "zrušit: ComGate odmítne vrácení (zrušení projde, dobropis 0)",
    fixture: async (a) => {
      const fx = await capturedOrder(a)
      await manualHistory(a, fx, fx.total)
      return fx
    },
    action: async ({ api, fx }) => {
      await fetch(`${MOCK_URL}/__mock/replies`, { method: "POST", body: JSON.stringify([{ route: "POST /ext/payments.comgate.cz/v2.0/refund.json", status: 200, body: { code: 1400, message: "Refund refused (mock)" } }]) })
      const r = await api("POST", `/admin/orders/${fx.order}/cancel`, {})
      await fetch(`${MOCK_URL}/__mock/replies`, { method: "POST", body: "[]" })
      return r
    },
  },
]

// ── zrušení objednávky s dárkovým poukazem (gift-voucher-orders) ─────────────────
async function voucherCode(a, value) {
  return ok(await a.api("POST", "/admin/gift-vouchers", { kind: "physical", value, buyer_name: `${a.prefix}`, payment: "cash", paid: true, send: false }), "poukaz").gift_voucher?.code
}

claimsScenarios.push(
  {
    ...common,
    name: "zrušit: uplatněný poukaz (částka zpět na poukaz, kód znovu aktivní)",
    fixture: async (a) => {
      const code = await voucherCode(a, 300)
      return { ...(await orderOf(a, { shipping: SO.address, provider: PP.dobirka, promo: code })), code }
    },
    // Kód poukazu je náhodný (u dvojčat jiný).
    extraIds: ({ fx }) => ({ kod: fx.code }),
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/cancel`, {}),
  },
  {
    ...common,
    name: "zrušit: koupený nezaplacený + zaplacený a uplatněný poukaz",
    fixture: async (a) => {
      const fx = await orderOf(a, { shipping: SO.pickup, provider: PP.pickup })
      const item = fx.items[0].id
      // Kód jedinečný na stranu i scénář: předpona bez „aw3“ (strana + čas + pořadí). Dřív
      // posledních 8 znaků předpony — od 10. scénáře běhu z nich vypadla strana a B narazil
      // na kód A (`IDX_gift_voucher_code_unique`).
      const code = (n) => `${a.prefix.slice(3)}${n}`.toUpperCase()
      const row = (n, payment, extra = "") =>
        a.db.query(
          `insert into gift_voucher (id, code, kind, initial_value, balance, currency_code, valid_until, buyer_name, payment_method, payment_status, order_id, order_line_item_id, status, created_at, updated_at)
           values ($1, $2, 'electronic', 1000, 1000, 'czk', now() + interval '1 year', 'rs-claims', 'order', $3, $4, $5, 'active', now(), now())`,
          [`gv_${a.prefix}${n}`.slice(0, 40), code(n), payment, fx.order, `${item}#${n}${extra}`],
        )
      await row(1, "pending")
      await row(2, "paid")
      await row(3, "paid")
      await a.db.query(`insert into gift_voucher_redemption (id, voucher_id, amount, order_id, note, created_at, updated_at) values ($1, $2, 200, null, 'jinde', now(), now())`, [`gvr_${a.prefix}`, `gv_${a.prefix}3`.slice(0, 40)])
      return { ...fx, codes: [1, 2, 3].map(code) }
    },
    extraIds: ({ fx }) => Object.fromEntries(fx.codes.map((c, i) => [`kod${i + 1}`, c])),
    action: ({ api, fx }) => api("POST", `/admin/orders/${fx.order}/cancel`, {}),
  },
)

// ── žádosti: rozhodnutí, přijetí, vyřízení, vrácení peněz (return-requests/:id/*) ──
/**
 * Žádost k objednávce zapsaná rovnou do DB (jako po `POST /store/orders/:id/claims`):
 * `items` = [[index položky, kusy]], `invoice` = objednávka má fakturu iDoklad (dobropis).
 */
async function withClaim(a, fx, { kind = "odstoupeni", status = "pending", resolution = null, items = [[0, 1]], invoice = false, account = null } = {}) {
  const o = ok(await a.api("GET", `/admin/orders/${fx.order}?fields=id,email,display_id,*items`), "order").order
  const byVariant = o.items.filter((i) => i.variant_id).sort((x, y) => x.variant_id.localeCompare(y.variant_id))
  const lines = items.map(([i, q]) => {
    const it = byVariant[i]
    const unit = Math.round((it.total / it.quantity) * 100) / 100
    return { line_item_id: it.id, title: it.product_title ?? it.title, variant_title: it.variant_title ?? null, thumbnail: it.thumbnail ?? null, quantity: q, unit_price: unit, total: Math.round(unit * q * 100) / 100, currency_code: "czk" }
  })
  const id = `${a.prefix}rr`
  await a.db.query(
    `insert into return_request (id, order_id, order_display_id, email, customer_name, reason, kind, line_items, status, resolution, protocol_number, refund_account, channel, submitted_at, created_at, updated_at)
     values ($1, $2, $3, $4, 'Rs Cl', 'Nelíbí se mi barva (rs-claims).', $5, $6, $7, $8, $9, $10, 'online', now(), now(), now())`,
    [id, fx.order, String(o.display_id), o.email, kind, JSON.stringify(lines), status, resolution, `ODS-2026-${o.display_id}`, account],
  )
  if (invoice) await a.db.query(`update "order" set metadata = coalesce(metadata, '{}'::jsonb) || '{"idoklad_invoice_id": 7001, "idoklad_invoice_number": "20260001"}'::jsonb where id = $1`, [fx.order])
  return { ...fx, rr: id }
}
/**
 * Vrácení v přípravku jde přes Medusu, a ta stopu `metadata.refund_history` občas ztratí
 * (souběžné zápisy metadat odběrateli — u každé objednávky jinak). Přípravek ji proto po
 * vrácení zapíše znovu podle žádosti, ať obě dvojčata začínají stejně.
 */
async function refundedFixture(a, fx, body) {
  ok(await a.api("POST", `/admin/return-requests/${fx.rr}/refund`, body), "vrácení v přípravku")
  await new Promise((r) => setTimeout(r, 3000))
  const [{ refunds, kind }] = (await a.db.query("select refunds, kind from return_request where id = $1", [fx.rr])).rows
  const history = (refunds ?? []).map((e) => ({ amount: e.amount, currency_code: "czk", reason: `return:${kind}`, method: e.method, refunded_at: e.at, return_request_id: fx.rr, refund_id: e.id, ...(e.note ? { note: e.note } : {}), ...(e.scope ? { scope: e.scope } : {}), ...(e.items ? { items: e.items } : {}), lines: e.lines }))
  await a.db.query(`update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('refund_history', $2::jsonb) where id = $1`, [fx.order, JSON.stringify(history)])
  return fx
}
const rr = (api, fx, what, body = {}) => api("POST", `/admin/return-requests/${fx.rr}/${what}`, body)
// Číslo protokolu nese číslo objednávky (u dvojčat jiné), adresa PDF ULID.
// Klíč alarmu hlídky nese otisk cesty (id žádosti s předponou strany); podpis adresy
// soukromého PDF má čas. PDF protokolu Rust nechá vykreslit obchod (\`/api/internal/pdf/render\`),
// Medusa ho kreslí sama — volání se nesrovnává, PDF hlídá \`pdf-copies-check.mjs\` (bajtově).
const claimCommon = {
  ...common,
  scrub: [...common.scrub, /-2026-\d+/g, /protokol-[a-z0-9-]+\.pdf/g, /dobropis-[a-z0-9-]+\.pdf/g, /\(VS \d+\)/g, /X-Amz-[A-Za-z]+=[^&"]+/g, /[0-9a-f]{10}(?=:20\d\d-)/g, /(?<=[a-z]-)[0-9a-f]{10}\b/g],
  ignoreKeys: [...common.ignoreKeys, "order_display_id"],
  ignoreCalls: [/^\/api\/internal\/pdf\/render/],
  sortArrays: ["lines", "items", "refunds"],
}

// Zrušení objednávky ze žádosti: kdo zapíše fázi Zrušeno (route s autorem, nebo souběžný
// odběratel `order.canceled` bez něj), je v Meduse náhoda — autor fáze se nesrovnává.
// Jediný výrobek: řádky košíku „vrátit vše“ jdou v pořadí položek objednávky, které Medusa
// neurčuje (u dvojčat jiné) — v textu e-mailu se seřadit nedají.
const ONE = [{ variant_id: V1, quantity: 2 }]
const cancelRace = { ...claimCommon, ignoreKeys: [...claimCommon.ignoreKeys, "stage_changed_by", "by"] }

claimsScenarios.push(
  { ...claimCommon, name: "žádost: zamítnout bez důvodu (400)", fixture: async (a) => withClaim(a, await orderOf(a), { kind: "reklamace" }), action: ({ api, fx }) => rr(api, fx, "decide", { decision: "reject" }) },
  { ...claimCommon, name: "žádost: zamítnout reklamaci (protokol, e-mail)", fixture: async (a) => withClaim(a, await orderOf(a), { kind: "reklamace" }), action: ({ api, fx }) => rr(api, fx, "decide", { decision: "reject", note: "Vada vznikla nevhodným používáním." }) },
  { ...claimCommon, name: "žádost: uznat reklamaci — oprava", fixture: async (a) => withClaim(a, await orderOf(a), { kind: "reklamace" }), action: ({ api, fx }) => rr(api, fx, "decide", { decision: "approve", resolution: "repair", note: "Opravíme." }) },
  { ...claimCommon, name: "žádost: uznat reklamaci bez způsobu (400)", fixture: async (a) => withClaim(a, await orderOf(a), { kind: "reklamace" }), action: ({ api, fx }) => rr(api, fx, "decide", { decision: "approve" }) },
  { ...claimCommon, name: "žádost: schválit odstoupení (karta, neodesláno)", fixture: async (a) => withClaim(a, await capturedOrder(a)), action: ({ api, fx }) => rr(api, fx, "decide", { decision: "approve" }) },
  { ...cancelRace, name: "žádost: schválit odstoupení nezaplacené dobírky + zrušit objednávku", fixture: async (a) => withClaim(a, await orderOf(a)), action: ({ api, fx }) => rr(api, fx, "decide", { decision: "approve", cancel_order: true }) },
  { ...claimCommon, name: "žádost: schválit a vrátit vše (karta, dobropis iDoklad)", fixture: async (a) => withClaim(a, await capturedOrder(a, { lines: ONE }), { invoice: true }), action: ({ api, fx }) => rr(api, fx, "decide", { decision: "approve", refund_now: true, note: "Vracím vše." }) },
  { ...claimCommon, name: "žádost: znovu rozhodnout (400)", fixture: async (a) => withClaim(a, await orderOf(a), { status: "approved", resolution: "refund" }), action: ({ api, fx }) => rr(api, fx, "decide", { decision: "approve" }) },
  { ...claimCommon, name: "žádost: zboží přijato", fixture: async (a) => withClaim(a, await orderOf(a), { status: "approved", resolution: "refund" }), action: ({ api, fx }) => rr(api, fx, "received", { note: "Dorazilo v pořádku." }) },
  { ...claimCommon, name: "žádost: zboží přijato u nerozhodnuté (400)", fixture: async (a) => withClaim(a, await orderOf(a)), action: ({ api, fx }) => rr(api, fx, "received", {}) },
  { ...claimCommon, name: "žádost: vyřízeno (oprava hotová)", fixture: async (a) => withClaim(a, await orderOf(a), { kind: "reklamace", status: "received", resolution: "repair" }), action: ({ api, fx }) => rr(api, fx, "resolve", { note: "Opraveno a odesláno." }) },
  { ...claimCommon, name: "žádost: stornovat", fixture: async (a) => withClaim(a, await orderOf(a)), action: ({ api, fx }) => rr(api, fx, "cancel", { note: "Zákazník si to rozmyslel." }) },
  { ...claimCommon, name: "žádost: účet pro vrácení (platný, neplatný, smazat)", fixture: async (a) => withClaim(a, await orderOf(a)), action: async ({ api, fx }) => [await rr(api, fx, "refund-account", { account: "19-2000145399/0800" }), await rr(api, fx, "refund-account", { account: "123/0100" }), await rr(api, fx, "refund-account", { account: "" })] },
  // Cesta bez id (`:id`) = stejný klíč alarmu u obou stran: druhá ho už jen sloučí.
  { ...claimCommon, ignoreTables: ["notification"], name: "žádost: neexistující (404)", action: ({ api }) => api("POST", `/admin/return-requests/01NEEXISTUJE00000000000000/received`, {}) },
  // vrácení peněz
  { ...claimCommon, name: "vrátit: položka kartou (částečně, e-mail „vracíme“, dobropis)", fixture: async (a) => withClaim(a, await capturedOrder(a), { kind: "reklamace", status: "approved", resolution: "refund", invoice: true }), action: ({ api, fx }) => rr(api, fx, "refund", { lines: [{ type: "item", line_item_id: fx.items[0].id, quantity: 1 }], note: "Prasklina." }) },
  { ...claimCommon, name: "vrátit: odstoupení — vše i s poštovným kartou (vyřízeno)", fixture: async (a) => withClaim(a, await capturedOrder(a, { lines: ONE }), { status: "received", resolution: "refund", invoice: true }), action: ({ api, fx }) => rr(api, fx, "refund", { scope: "all" }) },
  { ...claimCommon, name: "vrátit: dobírka ručně převodem (účet ze žádosti)", fixture: async (a) => withClaim(a, await capturedOrder(a, { card: false }), { status: "received", resolution: "refund", account: "2000145399/0800" }), action: ({ api, fx }) => rr(api, fx, "refund", { lines: [{ type: "shipping" }, { type: "custom", amount: 120, label: "Zpětné poštovné" }] }) },
  { ...claimCommon, name: "vrátit: dvakrát (druhá refundace, součet)", fixture: async (a) => refundedFixture(a, await withClaim(a, await capturedOrder(a), { kind: "reklamace", status: "received", resolution: "refund" }), { amount: 100 }), action: ({ api, fx }) => rr(api, fx, "refund", { amount: 50, note: "Ještě sleva." }) },
  { ...claimCommon, name: "vrátit: chyby (prázdný košík, přes zbytek, neschváleno, poštovné u reklamace)", fixture: async (a) => withClaim(a, await capturedOrder(a), { kind: "reklamace", status: "approved", resolution: "refund" }), action: async ({ api, fx }) => [await rr(api, fx, "refund", {}), await rr(api, fx, "refund", { amount: 999999 }), await rr(api, fx, "refund", { lines: [{ type: "shipping" }] }), await rr(api, fx, "refund", { scope: "xx" })] },
  { ...claimCommon, name: "vrátit: ComGate odmítne (500, stopa odebrána)", fixture: async (a) => withClaim(a, await capturedOrder(a), { status: "received", resolution: "refund" }), action: async ({ api, fx }) => { await fetch(`${MOCK_URL}/__mock/replies`, { method: "POST", body: JSON.stringify([{ route: "POST /ext/payments.comgate.cz/v2.0/refund.json", status: 200, body: { code: 1400, message: "Refund refused (mock)" } }]) }); const r = await rr(api, fx, "refund", { amount: 100 }); await fetch(`${MOCK_URL}/__mock/replies`, { method: "POST", body: "[]" }); return r } },
  { ...claimCommon, name: "dobropis znovu (po chybě iDokladu)", fixture: async (a) => { const fx = await withClaim(a, await capturedOrder(a), { status: "received", resolution: "refund", invoice: true }); await a.db.query(`update return_request set refunds = $2 where id = $1`, [fx.rr, JSON.stringify([{ id: `${fx.rr}:1`, amount: 100, method: "manual", at: new Date().toISOString(), lines: [{ type: "custom", title: "Sleva", quantity: 1, unit_total: 100, amount: 100 }], credit_note: { status: "error", number: null, pdf_url: null, reason: "iDoklad nedostupný" } }])]); return fx }, action: async ({ api, fx }) => [await api("POST", `/admin/return-requests/${fx.rr}/refunds/${fx.rr}:1/credit-note`, {}), await api("POST", `/admin/return-requests/${fx.rr}/refunds/${fx.rr}:1/credit-note`, {}), await api("POST", `/admin/return-requests/${fx.rr}/refunds/x/credit-note`, {})] },
  { ...cancelRace, name: "zrušit objednávku po vrácení všeho (karta)", fixture: async (a) => refundedFixture(a, await withClaim(a, await capturedOrder(a), { status: "received", resolution: "refund" }), { scope: "all" }), action: async ({ api, fx }) => rr(api, fx, "cancel-order", {}) },
  { ...claimCommon, name: "zrušit objednávku se zbytkem (400) a u reklamace (400)", fixture: async (a) => withClaim(a, await capturedOrder(a), { status: "received", resolution: "refund" }), action: ({ api, fx }) => rr(api, fx, "cancel-order", {}) },
)

// ── čtení žádostí (díl „ftgaps“): seznam s penězi a případem, stránka žádosti ──────────
// Seznam se filtruje na objednávku přípravku (dvojčata mají každé svou) — jinak by v něm
// byly žádosti ostatních scénářů. Detail = `buildClaimDetail` (kroky, akce, košík „vrátit vše“).
claimsScenarios.push(
  {
    ...claimCommon,
    name: "žádosti: seznam k objednávce + detail (odstoupení, karta, neodesláno)",
    fixture: async (a) => withClaim(a, await capturedOrder(a)),
    action: async ({ api, fx }) => [await api("GET", `/admin/return-requests?order_id=${fx.order}&status=all`), await api("GET", `/admin/return-requests/${fx.rr}/detail`)],
  },
  {
    ...claimCommon,
    name: "žádosti: filtry seznamu (druh, otevřené, stránkování) + detail reklamace (dobírka)",
    fixture: async (a) => withClaim(a, await orderOf(a), { kind: "reklamace", status: "approved", resolution: "replace", items: [[0, 1], [1, 1]] }),
    action: async ({ api, fx }) => [
      await api("GET", `/admin/return-requests?order_id=${fx.order}&kind=reklamace&status=open&limit=1&offset=0`),
      await api("GET", `/admin/return-requests?order_id=${fx.order}&kind=odstoupeni&status=all`),
      await api("GET", `/admin/return-requests?order_id=${fx.order}`),
      await api("GET", `/admin/return-requests/${fx.rr}/detail`),
    ],
  },
  {
    ...claimCommon,
    name: "žádosti: detail po částečném vrácení (kroky, zbývá, refundace)",
    fixture: async (a) => refundedFixture(a, await withClaim(a, await capturedOrder(a), { kind: "reklamace", status: "received", resolution: "refund" }), { amount: 100 }),
    action: async ({ api, fx }) => [await api("GET", `/admin/return-requests/${fx.rr}/detail`), await api("GET", `/admin/return-requests?order_id=${fx.order}&status=all`)],
  },
  { ...claimCommon, name: "žádosti: detail neexistující (404)", action: ({ api }) => api("GET", `/admin/return-requests/01NEEXISTUJE00000000000000/detail`) },
)
