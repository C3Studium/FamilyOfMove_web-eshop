// Scénáře admin dílu 7 pro `admin-write-check.mjs` (poslední zápisy adminu: zakázky — výroba,
// doplatky, cena po domluvě, poptávka → objednávka; poukazy s ComGate; kurzy; akce s pravidly
// a kampaněmi; ceníky; sady; kolekce merchant-catalog; první ceny dopravy; náhledy e-mailů)
// + čtení, které potřebuje vlastní data (řazení `operations/discounts` přes 64 řádků).
// Tvar jako `admin-write-scenarios.mjs`.
import { warmAlarm } from "./admin-write-scenarios-6.mjs"

const MOCK = process.argv.find((a) => a.startsWith("--mock="))?.split("=").slice(1).join("=") ?? "http://127.0.0.1:9317"

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}
export const mockReplies = (list) => fetch(`${MOCK}/__mock/replies`, { method: "POST", body: JSON.stringify(list) })
const comgatePaid = (trans) => fetch(`${MOCK}/__mock/comgate/${trans}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "PAID" }) })

// Alarm z chyby Medusa podruhé neposílá (sloučení) — u chybových scénářů se zvonek nesrovnává.
const ERR = ["notification"]
const KDY = [/Kdy: [^\n]*/g]

export const scenarios7 = []

// ── Přehled: slevy (> 64 řádků → celý TimSort V8 s nekonzistentním srovnávačem) ──
const dropPromos = async ({ api, prefix }) => {
  for (;;) {
    const r = await api("GET", `/admin/promotions?q=${prefix}&fields=id&limit=100`)
    const list = r.body?.promotions ?? []
    if (!list.length) break
    for (const p of list) await api("DELETE", `/admin/promotions/${p.id}`)
  }
}
scenarios7.push({
  area: "prehled",
  name: "Přehled slevy: 70 kódů (běžící, koncepty, automatické) — řazení jako V8",
  fixture: async ({ api, prefix }) => {
    await dropPromos({ api, prefix: "aw3" })
    for (let i = 0; i < 70; i++) {
      const auto = i % 9 === 4
      ok(
        await api("POST", "/admin/promotions", {
          code: `${prefix}K${String(i).padStart(2, "0")}`,
          type: "standard",
          status: i % 3 === 0 ? "draft" : "active",
          is_automatic: auto,
          application_method: { type: "percentage", target_type: "order", value: 5 + (i % 7) },
        }),
        "akce",
      )
    }
    return {}
  },
  fixtureSettle: 1500,
  action: async ({ api }) => [await api("GET", "/admin/operations/discounts"), await api("GET", "/admin/operations/summary")],
  ignoreKeys: ["generated_at", "ends_in_days"],
  cleanup: dropPromos,
})

// ── Dárkové poukazy s platbou ComGate ────────────────────────────────────────
const VOUCHER_SCRUB = [/em_mock_\d+/g, /gift-voucher:(manual|pay):\S*/g, /-[0-9a-f]{8}\.pdf/g, /token=[0-9a-f]{32}/g, /MOCK-\d{4}-[0-9A-Z]{4}/g, /id=MOCK[^"&\s]*/g, /X-Amz-(Date|Signature)=[^&"]*/g, ...KDY]
const PDF_RENDER = [/^\/api\/internal\/pdf\/render/]
const codeIds = (v) => (v?.code ? { CODE: v.code, CODEF: `${v.code.slice(0, 4)}-${v.code.slice(4)}`, CODES: `${v.code.slice(0, 4)} ${v.code.slice(4)}` } : {})
const voucherOf = (res) => (Array.isArray(res) ? res.map((r) => r.body?.gift_voucher).find(Boolean) : res?.body?.gift_voucher)
const dropVouchers = async ({ db, prefix }) => {
  await db.query("update gift_voucher set status = 'cancelled', deleted_at = now() where buyer_name like $1", [`%${prefix}%`])
}
const comgateVoucher = async ({ api, prefix }, extra = {}) =>
  ok(await api("POST", "/admin/gift-vouchers", { kind: "electronic", value: 1500, buyer_name: `${prefix} Kupující`, buyer_email: `${prefix}@kupujici.test`, payment: "comgate", send: false, ...extra }), "poukaz").gift_voucher
/** Poukaz zaplacený přes ComGate (oznámení brány na Medusu → zachycení → poukaz zaplacen). */
const paidComgateVoucher = async (a, base) => {
  const v = await comgateVoucher(a)
  const s = (await a.db.query("select data->>'transId' as trans from payment_session where id = (select payment_session_id from gift_voucher where id = $1)", [v.id])).rows[0]
  await comgatePaid(s.trans)
  await fetch(`${base}/hooks/payment/pp_comgate_comgate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transId: s.trans }) })
  for (let i = 0; i < 30; i++) {
    const r = (await a.db.query("select payment_status from gift_voucher where id = $1", [v.id])).rows[0]
    if (r?.payment_status === "paid") break
    await new Promise((ok) => setTimeout(ok, 300))
  }
  return v
}
scenarios7.push(
  {
    area: "poukazy7",
    name: "poukaz ComGate: vystavit s odkazem a e-mailem kupujícímu, bez e-mailu → Medusa",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    extraIds: ({ res }) => codeIds(voucherOf(res)),
    action: async ({ api, prefix }) => [
      await api("POST", "/admin/gift-vouchers", { kind: "physical", value: 800, buyer_name: `${prefix} Jana`, buyer_email: `${prefix}@kupujici.test`, buyer_phone: "777 123 456", payment: "comgate", send: true }),
    ],
    cleanup: dropVouchers,
  },
  {
    area: "poukazy7",
    name: "poukaz ComGate: platební odkaz (nový, znovu týž, poslat e-mailem), zaplacený → 400",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    fixture: async (a) => ({ voucher: ok(await a.api("POST", "/admin/gift-vouchers", { kind: "electronic", value: 1200, buyer_name: `${a.prefix} Petr`, buyer_email: `${a.prefix}@kupujici.test`, recipient_email: `${a.prefix}@obdarovany.test`, payment: "transfer", paid: false }), "poukaz").gift_voucher }),
    extraIds: ({ fx }) => codeIds(fx.voucher),
    action: async ({ api, fx }) => [
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "payment_link" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "payment_link", send: true }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "mark_paid", method: "cash", send: false }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "payment_link" }),
    ],
    ignoreTables: ERR,
    cleanup: dropVouchers,
  },
  {
    area: "poukazy7",
    name: "poukaz ComGate: vrátit peníze přes bránu, podruhé 400",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    fixture: async (a) => ({ voucher: await paidComgateVoucher(a, process.env.MEDUSA_URL ?? "http://localhost:9316") }),
    fixtureSettle: 4000,
    extraIds: ({ fx }) => codeIds(fx.voucher),
    action: async ({ api, fx }) => [
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "mark_unpaid" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "refund", note: "Zákazník odstoupil" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "refund" }),
    ],
    ignoreTables: ERR,
    cleanup: dropVouchers,
  },
)

// ── zakázky: zahájení výroby, výzva k doplatku, zaplaceno na místě ───────────
// Objednávka s cenou po domluvě (nativně 0 Kč) — kopie její zakázky v dané fázi, původní schovaná.
const MTO_ORDER7 = "order_01M92ZRCRYXMCRSV6S0M9ABHFP"
const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ulid = () => Array.from({ length: 26 }, (_, i) => CROCK[i === 0 ? 0 : Math.floor(Math.random() * 32)]).join("")
const mtoFixture7 = (stage, extraSql, requests = []) => async ({ db }) => {
  const base = (await db.query("select id from production_order where order_id = $1 order by created_at limit 1", [MTO_ORDER7])).rows[0]
  await db.query("update production_order set deleted_at = now() where id = $1", [base.id])
  const id = ulid()
  const cols = (await db.query("select column_name from information_schema.columns where table_name = 'production_order' and column_name not in ('id','stage','created_at','updated_at','deleted_at')")).rows.map((r) => `"${r.column_name}"`)
  await db.query(`insert into production_order (id, stage, created_at, updated_at, ${cols.join(",")}) select $1, $2, now(), now(), ${cols.join(",")} from production_order where id = $3`, [id, stage, base.id])
  if (extraSql) await db.query(`update production_order set ${extraSql} where id = $1`, [id])
  for (const r of requests) {
    await db.query(
      `insert into production_payment_request (id, type, status, amount, raw_amount, currency_code, idempotency_key, production_order_id, payment_url, sent_at, paid_at)
       values ($1, $2, $3, $4::numeric, jsonb_build_object('value', $4::numeric::text, 'precision', 20), 'czk', $5, $6, $7, now() - interval '2 days', case when $3::text = 'paid' then now() - interval '9 days' end)`,
      [ulid(), r.type, r.status, r.amount, `${r.type}:${id}:${r.amount}`, id, r.url ?? null],
    )
  }
  await db.query("update merchant_order_state set stage = 'received', stage_history = '[]'::jsonb, stage_changed_by = null where order_id = $1", [MTO_ORDER7])
  const meta = (await db.query('select metadata from "order" where id = $1', [MTO_ORDER7])).rows[0].metadata
  return { po: id, meta }
}
const dropPo7 = async ({ db, fx }) => {
  if (fx?.po) {
    await db.query("update production_order set deleted_at = now() where id = $1", [fx.po])
    // Kolekce doplatku této kopie (jinak by ji druhá strana našla na objednávce).
    const pcs = (await db.query("select id from payment_collection where metadata->>'production_order_id' = $1", [fx.po])).rows.map((r) => r.id)
    if (pcs.length) {
      await db.query("delete from order_payment_collection where payment_collection_id = any($1)", [pcs])
      await db.query("update payment_session set deleted_at = now() where payment_collection_id = any($1)", [pcs])
      await db.query("update payment_collection set deleted_at = now() where id = any($1)", [pcs])
    }
  }
  await db.query("update production_order set deleted_at = null where order_id = $1 and id = (select id from production_order where order_id = $1 order by created_at limit 1)", [MTO_ORDER7])
  // Faktury iDokladu (mock dává obě stranám doklad 7001) a jejich e-maily.
  if (fx?.meta) await db.query('update "order" set metadata = $2 where id = $1', [MTO_ORDER7, fx.meta])
  await db.query("delete from notification where idempotency_key like 'invoice:%'")
}
const MTO_SCRUB7 = [/faktura-\d+-[0-9A-Z]{26}/g, /[0-9a-f]{64}/g, /em_mock_\d+/g, /Kdy: [^\n]*/g, /-[0-9a-f]{8}\.pdf/g, /X-Amz-(Date|Signature)=[^&"]*/g, /token=[0-9a-f]{32}/g, /MOCK-\d{4}-[0-9A-Z]{4}/g, /balance-offline:[0-9A-Z]{26}:\d+/g, /\d{1,2}\. \d{1,2}\. \d{4} v \d{2}:\d{2}/g]
const act7 = (fx, body) => ({ production_order_id: fx.po, ...body })
const ACT7 = `/admin/made-to-order/orders/${MTO_ORDER7}/actions`
scenarios7.push(
  {
    area: "zakazky7",
    name: "zakázka: zahájit výrobu (synchronní e-mail, fáze Zpracovává se), podruhé bez e-mailu",
    scrub: MTO_SCRUB7,
    fixture: mtoFixture7("confirmed", "estimated_completion_at = '2027-02-10T00:00:00Z'"),
    action: async ({ api, fx }) => [await api("POST", ACT7, act7(fx, { action: "start_production" })), await api("POST", ACT7, act7(fx, { action: "start_production" }))],
    ignoreTables: ERR,
    ignoreKeys: ["production_started_at", "production_start_notified_at"],
    cleanup: dropPo7,
  },
  {
    area: "zakazky7",
    name: "zakázka: zahájit výrobu — špatná fáze, cena po domluvě bez ceny / bez zálohy",
    scrub: MTO_SCRUB7,
    fixture: mtoFixture7("in_production", "agreed_total = 0, raw_agreed_total = null"),
    action: async ({ api, fx, db }) => {
      const out = [await api("POST", ACT7, act7(fx, { action: "start_production" }))]
      await db.query("update production_order set stage = 'confirmed', agreed_total = 2000, raw_agreed_total = '{\"value\":\"2000\",\"precision\":20}', deposit_amount = 500, raw_deposit_amount = '{\"value\":\"500\",\"precision\":20}' where id = $1", [fx.po])
      out.push(await api("POST", ACT7, act7(fx, { action: "start_production" })))
      await db.query("update production_order set stage = 'specification_pending' where id = $1", [fx.po])
      out.push(await api("POST", ACT7, act7(fx, { action: "start_production" })))
      return out
    },
    ignoreTables: ERR,
    cleanup: dropPo7,
  },
  {
    area: "zakazky7",
    name: "zakázka: výzva k doplatku (poštovné zvlášť, ComGate, e-mail), znovu týž odkaz",
    scrub: MTO_SCRUB7,
    fixture: mtoFixture7("in_production", "agreed_total = 2000, raw_agreed_total = '{\"value\":\"2000\",\"precision\":20}'", [{ type: "deposit", status: "paid", amount: 500 }]),
    action: async ({ api, fx }) => [
      await api("POST", ACT7, act7(fx, { action: "request_balance", shipping_total: "129", packaging_total: 20.004 })),
      await api("POST", ACT7, act7(fx, { action: "request_balance" })),
      await api("POST", ACT7, act7(fx, { action: "request_balance", shipping_total: -1 })),
    ],
    ignoreTables: ERR,
    settle: 5000,
    cleanup: dropPo7,
  },
  {
    area: "zakazky7",
    name: "zakázka: zaplaceno na místě (celý doplatek, otevřená výzva zrušena) + chyby",
    scrub: MTO_SCRUB7,
    ignoreCalls: [/^\/api\/internal\/pdf\/render/],
    fixture: mtoFixture7("awaiting_balance", "agreed_total = 2000, raw_agreed_total = '{\"value\":\"2000\",\"precision\":20}'", [
      { type: "deposit", status: "paid", amount: 500 },
      { type: "balance", status: "sent", amount: 1400, url: "https://payments.comgate.cz/client/instructions/index?id=TEST-7" },
    ]),
    action: async ({ api, fx }) => [
      await api("POST", ACT7, act7(fx, { action: "settle_balance_offline", method: "kartou" })),
      await api("POST", ACT7, act7(fx, { action: "settle_balance_offline", method: "cash", amount: 100 })),
      await api("POST", ACT7, act7(fx, { action: "settle_balance_offline", method: "cash", amount: 1500.004, note: "  zaplatila u pultu " })),
      await api("POST", ACT7, act7(fx, { action: "settle_balance_offline", method: "bank_transfer" })),
    ],
    ignoreTables: ERR,
    ignoreKeys: ["request_id"],
    settle: 8000,
    cleanup: dropPo7,
  },
)

// ── merchant-catalog: úprava kolekce (název, adresa, kategorie, profil) ─────────
const CAT_A = "pcat_01M915NFWCR0TQXXMMYPM0W05R" // Drobné radosti (bez kolekce)
const CAT_B = "pcat_01M915NFWY65Q8HW6SSRNT6ECF" // Přívěsky
const CAT_TAKEN = "pcat_01M915GZHZNTV06CQRNF244V8M" // Výrobky (patří ukázkové kolekci)
const collFixture = (withProfile) => async ({ api, prefix }) => {
  const body = { title: `${prefix} Kolekce`, handle: `${prefix}-kolekce`, categories: [{ category_id: CAT_A, display_order: 4 }] }
  if (withProfile) body.profile = { description: "Původní", storefront_visible: false }
  return { coll: ok(await api("POST", "/admin/merchant-catalog/collections", body), "kolekce").collection }
}
const dropColl = async ({ api, fx, db }) => {
  if (fx?.coll) {
    await db.query("delete from collection_category_assignment where collection_id = $1", [fx.coll.id])
    await db.query("delete from collection_profile where collection_id = $1", [fx.coll.id])
    await db.query("update product_collection set deleted_at = now() where id = $1", [fx.coll.id])
  }
}
scenarios7.push(
  {
    area: "katalog7",
    name: "kolekce: úprava jako v adminu (název, adresa, kategorie, profil) + jen profil",
    fixture: collFixture(true),
    action: async ({ api, fx, prefix }) => [
      await api("PATCH", `/admin/merchant-catalog/collections/${fx.coll.id}`, {
        title: `${prefix} Nová`, handle: `${prefix}-nova`, category_ids: [CAT_B, CAT_A],
        profile: { description: "Popis", cover_image_url: "https://img.test/a.jpg", mobile_image_url: null, storefront_visible: true, display_order: 3, seo_title: null, seo_description: "SEO" },
      }),
      await api("PATCH", `/admin/merchant-catalog/collections/${fx.coll.id}`, { profile: { display_order: 3 } }),
      await api("PATCH", `/admin/merchant-catalog/collections/${fx.coll.id}`, { categories: [] }),
    ],
    // Přiřazení z první odpovědi třetí úprava smaže natvrdo (v rozdílu DB nejsou).
    ignoreKeys: ["assignment_id"],
    cleanup: dropColl,
  },
  {
    area: "katalog7",
    name: "kolekce: bez profilu → založí profil",
    fixture: collFixture(false),
    action: async ({ api, fx, db }) => {
      await db.query("delete from collection_profile where collection_id = $1", [fx.coll.id])
      return [await api("PATCH", `/admin/merchant-catalog/collections/${fx.coll.id}`, { profile: { seo_title: "Titulek" } })]
    },
    cleanup: dropColl,
  },
  {
    area: "katalog7",
    // Výrobky (`product_ids`) umí od `rs/feat-admin` Rust — scénáře `kolekcefa`.
    name: "kolekce: kategorie jiné kolekce / neexistující, neznámá kolekce → Medusa",
    fixture: collFixture(false),
    ignoreTables: ERR,
    scrub: KDY,
    errorAlarms: true,
    action: async ({ api, fx }) => {
      return [
        await api("PATCH", `/admin/merchant-catalog/collections/${fx.coll.id}`, { category_ids: [CAT_TAKEN] }),
        await api("PATCH", `/admin/merchant-catalog/collections/${fx.coll.id}`, { category_ids: ["pcat_nope"] }),
        await api("PATCH", "/admin/merchant-catalog/collections/pcol_nope", { title: "x" }),
      ]
    },
    cleanup: dropColl,
  },
)

// ── akce s pravidly a kampaní, pravidla ceníků ───────────────────────────────
const firstId7 = async (db, sql) => (await db.query(sql)).rows[0]?.id ?? null
scenarios7.push(
  {
    area: "akce7",
    name: "akce: kód s pravidly (region, země, skupina, e-mail) a kampaní",
    fixture: async ({ api, prefix, db }) => {
      const campaign = ok(await api("POST", "/admin/campaigns", { name: `${prefix} Kampaň`, campaign_identifier: `${prefix}-kamp` }), "kampaň").campaign
      return { campaign: campaign.id, region: await firstId7(db, "select id from region where deleted_at is null order by id limit 1"), group: await firstId7(db, "select id from customer_group where deleted_at is null order by id limit 1") }
    },
    action: async ({ api, prefix, fx }) => [
      await api("POST", "/admin/promotions", {
        code: `${prefix}PRAV`, type: "standard", status: "active", is_automatic: false, campaign_id: fx.campaign,
        application_method: { type: "percentage", target_type: "order", value: 12, allocation: "across" },
        rules: [
          { attribute: "region.id", operator: "in", values: [fx.region] },
          { attribute: "shipping_address.country_code", operator: "in", values: ["cz", "sk"] },
          { attribute: "customer.groups.id", operator: "eq", values: fx.group ?? "cusgroup_x", description: "Věrní" },
          { attribute: "email", operator: "ne", values: [] },
        ],
      }),
    ],
    cleanup: async ({ api, prefix, db }) => {
      await dropPromos({ api, prefix })
      await db.query("update promotion_campaign set deleted_at = now() where campaign_identifier like $1", [`${prefix}%`])
    },
  },
  {
    area: "akce7",
    // Od `rs/feat-admin` obojí v Rustu (404 kampaně jako modul akcí, cílení na položky).
    name: "akce: neznámá kampaň, cílení na položky",
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api, prefix }) => [
      await api("POST", "/admin/promotions", { code: `${prefix}NOCAMP`, type: "standard", campaign_id: "procamp_nope", application_method: { type: "fixed", target_type: "order", value: 50, currency_code: "czk" } }),
      await api("POST", "/admin/promotions", { code: `${prefix}ITEMS`, type: "standard", application_method: { type: "percentage", target_type: "items", allocation: "across", value: 5 } }),
    ],
    cleanup: ({ api, prefix }) => dropPromos({ api, prefix }),
  },
  {
    area: "ceniky7",
    name: "ceník: se skupinou zákazníků, změna pravidel, zrušení pravidel",
    fixture: async ({ db }) => ({ group: await firstId7(db, "select id from customer_group where deleted_at is null order by id limit 1") }),
    action: async ({ api, prefix, fx }) => {
      const g = fx.group ?? "cusgroup_x"
      const r1 = await api("POST", "/admin/price-lists", { title: `${prefix} Ceník`, description: "Pro skupinu", status: "draft", type: "sale", rules: { "customer.groups.id": [g] }, prices: [] })
      const id = r1.body?.price_list?.id
      return [
        r1,
        await api("POST", `/admin/price-lists/${id}`, { rules: { "customer.groups.id": [g, "cusgroup_neni"] } }),
        await api("POST", `/admin/price-lists/${id}`, { title: `${prefix} Ceník 2`, rules: {} }),
        await api("DELETE", `/admin/price-lists/${id}`),
      ]
    },
  },
)

// ── zakázky: cena po domluvě ─────────────────────────────────────────────────
scenarios7.push(
  {
    area: "zakazky7",
    name: "zakázka: cena po domluvě (záloha částkou, poštovné, balné) + chyby + procentem",
    scrub: MTO_SCRUB7,
    ignoreCalls: [/^\/api\/internal\/pdf\/render/],
    fixture: mtoFixture7("specification_pending"),
    action: async ({ api, fx }) => [
      await api("POST", ACT7, act7(fx, { action: "send_agreed_price", agreed_total: 2400, deposit_amount: 700, shipping_total: 129, packaging_total: "20" })),
      await api("POST", ACT7, act7(fx, { action: "send_agreed_price", agreed_total: 2400, deposit_amount: 1300 })),
      await api("POST", ACT7, act7(fx, { action: "send_agreed_price", agreed_total: 0 })),
      await api("POST", ACT7, act7(fx, { action: "send_agreed_price", agreed_total: 1000, packaging_total: -2 })),
      await api("POST", ACT7, act7(fx, { action: "send_agreed_price", agreed_total: 1999.995, deposit_percentage: 60 })),
    ],
    ignoreTables: ERR,
    settle: 8000,
    cleanup: dropPo7,
  },
  {
    area: "zakazky7",
    name: "zakázka: cena po domluvě s neznámou dopravou (404, cena se neposílá)",
    fixture: mtoFixture7("confirmed"),
    action: async ({ api, fx }) => [await api("POST", ACT7, act7(fx, { action: "send_agreed_price", agreed_total: 1500, shipping_option_id: "so_neni" }))],
    ignoreTables: ERR,
    scrub: KDY,
    cleanup: dropPo7,
  },
)

// ── kurzy: faktura k rezervaci (iDoklad mock) ────────────────────────────────
const termFixture7 = async ({ api, prefix }) => {
  const t = ok(await api("POST", "/admin/courses/terms", { title: `${prefix} Točení`, location: "Dílna", starts_at: "2027-03-06T09:00:00.000Z", capacity: 4, price_single: 1200, price_two: 2200, status: "published" }), "termín").term
  const r1 = ok(await api("POST", `/admin/courses/terms/${t.id}/reservations`, { name: "Jana Účastnice", party_size: 2, email: `${prefix}@kurz.test`, phone: "777 000 111" }), "rezervace 1")
  ok(await api("PATCH", `/admin/courses/reservations/${r1.reservation.id}`, { payment_status: "paid" }), "zaplaceno")
  const r2 = ok(await api("POST", `/admin/courses/terms/${t.id}/reservations`, { name: "Nezaplaceno", party_size: 1, phone: "602 000 000" }), "rezervace 2")
  return { term: t, paid: r1.reservation, unpaid: r2.reservation }
}
const COURSE_SCRUB = [/pozvanka-[0-9a-f]{8}/g, /em_mock_\d+/g, /token=[0-9a-f]{32}/g, /faktura-\d+-[0-9A-Z]{26}/g, /X-Amz-(Date|Signature)=[^&"]*/g, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, ...KDY]
scenarios7.push({
  area: "kurzy7",
  name: "kurz: faktura k zaplacené rezervaci (iDoklad, e-mail s fakturou), podruhé už existuje, nezaplacená → 400",
  fixture: termFixture7,
  scrub: COURSE_SCRUB,
  ignoreKeys: ["paid_at"],
  action: async ({ api, fx }) => [
    await api("POST", `/admin/courses/reservations/${fx.paid.id}/invoice`),
    await api("POST", `/admin/courses/reservations/${fx.paid.id}/invoice`),
    await api("POST", `/admin/courses/reservations/${fx.unpaid.id}/invoice`),
    await api("POST", "/admin/courses/reservations/cres_nope/invoice"),
  ],
  ignoreTables: ERR,
  cleanup: async ({ db, prefix }) => {
    await db.query("update course_term set deleted_at = now() where title like $1", [`${prefix}%`])
    await db.query("delete from notification where idempotency_key like 'course-invoice:%'")
  },
})

// ── kurzy: zrušení termínu (bez plateb kartou) ───────────────────────────────
scenarios7.push(
  {
    area: "kurzy7",
    name: "kurz: zrušit termín (rezervace zrušené, e-maily, zaplaceno na místě k ručnímu vrácení), podruhé 400",
    fixture: termFixture7,
    scrub: [/em_mock_\d+/g, /token=[0-9a-f]{32}/g, ...KDY],
    action: async ({ api, fx }) => [
      await api("POST", `/admin/courses/terms/${fx.term.id}/cancel`),
      await api("POST", `/admin/courses/terms/${fx.term.id}/cancel`),
      await api("POST", "/admin/courses/terms/ct_nope/cancel"),
    ],
    ignoreTables: ERR,
    cleanup: async ({ db, prefix }) => {
      await db.query("update course_term set deleted_at = now() where title like $1", [`${prefix}%`])
    },
  },
  {
    area: "kurzy7",
    name: "kurz: zrušit termín se zaplacenou kartou → Medusa (vrácení přes ComGate)",
    errorAlarms: true,
    fixture: async (a) => {
      const fx = await termFixture7(a)
      await a.db.query("update course_reservation set payment_method = 'online', payment_status = 'paid', paid_at = now() where id = $1", [fx.paid.id])
      return fx
    },
    ignoreTables: ERR,
    scrub: [/em_mock_\d+/g, /token=[0-9a-f]{32}/g, ...KDY],
    action: async ({ api, fx }) => [await api("POST", `/admin/courses/terms/${fx.term.id}/cancel`)],
    cleanup: async ({ db, prefix }) => {
      await db.query("update course_term set deleted_at = now() where title like $1", [`${prefix}%`])
    },
  },
)

// ── kurzy: založení termínů (průvodce: dny + čas, opakování) ─────────────────
const dropTerms7 = async ({ db, prefix }) => {
  await db.query("update course_term set deleted_at = now() where title like $1", [`${prefix}%`])
}
scenarios7.push(
  {
    area: "kurzy7",
    name: "kurz: založit termíny — dny + čas + týdenní opakování (přes změnu času), znovu = přeskočit, začátek bez opakování",
    action: async ({ api, prefix }) => {
      const base = { title: ` ${prefix} Točení `, location: " Dílna ", capacity: 6, price_single: 1200, price_two: 2200, duration_minutes: 120, status: "published", note: "  Zástěru s sebou " }
      return [
        await api("POST", "/admin/courses/terms", { ...base, days: ["2027-03-20", "2027-03-18", "2027-03-18"], time: "17:30", repeat: { frequency: "weekly", until: "2027-04-08" } }),
        await api("POST", "/admin/courses/terms", { ...base, days: ["2027-03-25"], time: "17:30" }),
        await api("POST", "/admin/courses/terms", { ...base, title: `${prefix} Glazování`, starts_at: "2027-05-01T08:00:00.000Z", group_min: 4, price_group_per_person: 900, volume_pricing_enabled: false, price_child: 500, child_max_age: 12 }),
        await api("POST", "/admin/courses/terms", { ...base, title: `${prefix} Týdně`, starts_at: "2027-10-10T16:00:00+02:00", repeat: { frequency: "weekly", until: "2027-11-07" } }),
      ]
    },
    cleanup: dropTerms7,
  },
  {
    area: "kurzy7",
    name: "kurz: založit termíny — chybný čas, den, konec opakování před začátkem",
    // Čtyři chyby 400 se stejným podpisem — klíč alarmu dne předem (`warmAlarm`, díl 6).
    fixture: async ({ api, prefix }) => (await warmAlarm(api, "POST", "/admin/courses/terms", { title: `${prefix} X`, location: "Dílna", capacity: 2, price_single: 0, days: ["2027-03-18"], time: "25:00" }), {}),
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api, prefix }) => {
      const base = { title: `${prefix} X`, location: "Dílna", capacity: 2, price_single: 0 }
      return [
        await api("POST", "/admin/courses/terms", { ...base, days: ["2027-03-18"], time: "25:00" }),
        await api("POST", "/admin/courses/terms", { ...base, days: ["2027-02-30"], time: "10:00" }),
        await api("POST", "/admin/courses/terms", { ...base, starts_at: "2027-05-01T08:00:00.000Z", repeat: { frequency: "weekly", until: "2027-04-01" } }),
        await api("POST", "/admin/courses/terms", { ...base, days: ["2027-03-18"], time: "10:00", repeat: { frequency: "weekly", until: "2027-02-31" } }),
      ]
    },
    cleanup: dropTerms7,
  },
  {
    area: "kurzy7",
    name: "kurz: založit termín — neplatné tělo → Medusa",
    errorAlarms: true,
    cut: true,
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api, prefix }) => [
      await api("POST", "/admin/courses/terms", { title: `${prefix} X`, location: "Dílna", capacity: 0, price_single: 100, days: ["2027-03-18"], time: "10:00" }),
      await api("POST", "/admin/courses/terms", { title: `${prefix} X`, location: "Dílna", capacity: 3, price_single: 100 }),
    ],
    cleanup: dropTerms7,
  },
)

// ── kurzy: hromadná úprava termínů ───────────────────────────────────────────
scenarios7.push({
  area: "kurzy7",
  name: "kurz: hromadná úprava — vybrané (kapacita pod obsazenost přeskočí), období, prázdná úprava",
  fixture: async (a) => {
    const fx = await termFixture7(a)
    const t2 = ok(await a.api("POST", "/admin/courses/terms", { title: `${a.prefix} Glazura`, location: "Dílna", starts_at: "2031-06-10T15:00:00.000Z", capacity: 5, price_single: 900, status: "published" }), "termín 2").term
    return { ...fx, t2 }
  },
  scrub: KDY,
  ignoreTables: ERR,
  // Seznam termínů v odpovědi obsahuje celou kopii DB (i cizí termíny) — srovnávají se jen naše.
  action: async ({ api, fx }) => {
    const out = []
    const pick = (r) => ({ ...r, body: r.body?.terms ? { ...r.body, terms: r.body.terms.filter((t) => [fx.term.id, fx.t2.id].includes(t.id)) } : r.body })
    out.push(pick(await api("POST", "/admin/courses/terms/bulk", { scope: { kind: "terms", ids: [fx.term.id, fx.t2.id] }, patch: { capacity: 2, note: " Přineste zástěru ", price_child: 450 } })))
    out.push(pick(await api("POST", "/admin/courses/terms/bulk", { scope: { kind: "period", from: "2031-06-30", to: "2031-06-01" }, patch: { price_single: 950, price_two: null, group_min: 3, price_group_per_person: 800 } })))
    out.push(pick(await api("POST", "/admin/courses/terms/bulk", { scope: { kind: "terms", ids: [fx.term.id] }, patch: {} })))
    return out
  },
  cleanup: async ({ db, prefix }) => {
    await db.query("update course_term set deleted_at = now() where title like $1", [`${prefix}%`])
  },
})
scenarios7.push({
  area: "kurzy7",
  name: "kurz: hromadná úprava — výběr bez živého termínu → 400",
  scrub: KDY,
  ignoreTables: ERR,
  action: async ({ api }) => [await api("POST", "/admin/courses/terms/bulk", { scope: { kind: "terms", ids: ["ct_nope"] }, patch: { note: "x" } })],
})

// ── texty e-mailů: náhled podob majitelky ────────────────────────────────────
const EMAIL_CATALOG7 = [
  { id: "order-placed", subject: "Děkujeme za objednávku", fields: { title: "Děkujeme" } },
  { id: "merchant-daily-summary", subject: "Souhrn", fields: { title: "Včera" } },
]
scenarios7.push({
  area: "emaily7",
  name: "texty e-mailů: náhled podob majitelky (nová objednávka, z poptávky, ostatní upozornění)",
  ignoreTables: ERR,
  scrub: KDY,
  action: async ({ api }) => {
    await mockReplies([
      { route: "GET /api/internal/email/templates", status: 200, body: { templates: EMAIL_CATALOG7 } },
      { route: "POST /api/internal/email/render", status: 200, body: { html: "<p>majitelka</p>", subject: "Ze šablony", text: "x" } },
    ])
    const out = []
    for (const t of ["merchant-notification#zaplacena", "merchant-notification#dobirka", "merchant-notification#z-poptavky", "merchant-notification"])
      out.push(await api("POST", "/admin/email-texty/nahled", { template: t, values: { subject: "nic" } }))
    await mockReplies([])
    return out
  },
})

// ── merchant-catalog: založení a smazání kolekce ─────────────────────────────
scenarios7.push(
  {
    area: "katalog7",
    name: "kolekce: založit (adresa z názvu, profil, kategorie)",
    action: async ({ api, prefix }) => {
      const r1 = await api("POST", "/admin/merchant-catalog/collections", { title: `${prefix} Jarní Kolekce`, categories: [{ category_id: CAT_A, display_order: 2 }, { category_id: CAT_B }], profile: { description: "Jaro", storefront_visible: false } })
      const r2 = await api("POST", "/admin/merchant-catalog/collections", { title: `${prefix} Bez profilu`, handle: `${prefix}-bez` })
      return [r1, r2]
    },
    cleanup: async ({ db, prefix }) => {
      const ids = (await db.query("select id from product_collection where title like $1", [`${prefix}%`])).rows.map((r) => r.id)
      await db.query("delete from collection_category_assignment where collection_id = any($1)", [ids])
      await db.query("delete from collection_profile where collection_id = any($1)", [ids])
      await db.query("update product_collection set deleted_at = now() where id = any($1)", [ids])
    },
  },
  {
    area: "katalog7",
    name: "kolekce: založit s výrobky / obsazenou kategorií, smazat neexistující → Medusa",
    errorAlarms: true,
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api, prefix }) => [
      await api("POST", "/admin/merchant-catalog/collections", { title: `${prefix} S kategorií`, category_ids: [CAT_TAKEN] }),
      await api("DELETE", "/admin/merchant-catalog/collections/pcol_nope"),
    ],
  },
)
scenarios7.push({
  area: "katalog7",
  name: "kolekce: smazat (profil a kategorie natvrdo, kolekce měkce)",
  fixture: collFixture(true),
  action: async ({ api, fx }) => [await api("DELETE", `/admin/merchant-catalog/collections/${fx.coll.id}`)],
  cleanup: dropColl,
})
