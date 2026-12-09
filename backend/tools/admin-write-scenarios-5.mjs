// Scénáře admin dílu 5 pro `admin-write-check.mjs` (zápisy modulů projektu: výprodeje,
// sezónní výběry, akce, zakázky, poukazy, kurzy, sady, texty… — newsletter je ve ValeCMS Studiu).
// Tvar jako `admin-write-scenarios.mjs`.

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

/** Zveřejněný výrobek se dvěma variantami a cenami v Kč (přes Medusu). */
export async function publishedProduct({ api, prefix }, extra = {}) {
  const stores = ok(await api("GET", "/admin/stores?fields=id,default_sales_channel_id"), "stores").stores
  const profiles = ok(await api("GET", "/admin/shipping-profiles?limit=100"), "profiles").shipping_profiles
  const body = {
    title: `${prefix} Váza`,
    handle: `${prefix.toLowerCase()}-vaza`,
    status: "published",
    shipping_profile_id: (profiles.find((p) => p.type === "default") ?? profiles[0]).id,
    sales_channels: [{ id: stores[0].default_sales_channel_id }],
    options: [{ title: "Velikost", values: ["Malá", "Velká"] }],
    variants: [
      { title: "Malá", sku: `${prefix}-M`, manage_inventory: false, options: { Velikost: "Malá" }, prices: [{ currency_code: "czk", amount: 400 }, { currency_code: "eur", amount: 16 }] },
      { title: "Velká", sku: `${prefix}-V`, manage_inventory: false, options: { Velikost: "Velká" }, prices: [{ currency_code: "czk", amount: 650 }] },
    ],
    ...extra,
  }
  return ok(await api("POST", "/admin/products?fields=*variants", body), "product").product
}

const dropVyprodeje = async ({ api, prefix }) => {
  const r = await api("GET", "/admin/workbench/vyprodeje")
  for (const v of r.body?.vyprodeje ?? []) if (String(v.title).includes(prefix)) await api("DELETE", `/admin/workbench/vyprodeje/${v.id}`)
}
const dropProducts = async ({ api, prefix }) => {
  const r = await api("GET", `/admin/products?q=${prefix}&fields=id`)
  for (const p of r.body?.products ?? []) await api("DELETE", `/admin/products/${p.id}`)
}
const cleanupVyprodej = async (a) => {
  await dropVyprodeje(a)
  await dropProducts(a)
}

const vyprodejFixture = async (a) => {
  const product = await publishedProduct(a)
  const v = ok(await a.api("POST", "/admin/workbench/vyprodeje", { title: `${a.prefix} zimní`, type: "time", percent: 20, product_ids: [product.id] }), "výprodej").vyprodej
  return { product, vyprodej: v }
}

// Podpis cen výprodeje řadí id variant — ta jsou u každé strany jiná (náhodný konec ULID).
const SIG = [/"sig":"\[.*?\]"/g]
// Alarm z chyby Medusa podruhé neposílá (sloučení) — u chybových scénářů se zvonek nesrovnává.
const ERR = ["notification"]
// Čas v textu alarmu (minuta) se mezi stranami může lišit.
const KDY = [/Kdy: [^\n]*/g]

// Poukazy: kód je náhodný (u každé strany jiný), klíč ručního e-mailu nese čas, PDF otisk obsahu.
// Token stránky poukazu = HMAC id (id se liší), podepsané adresy PDF nesou čas.
// `em_mock_<n>` = pořadí volání mocku (Rust volá navíc kreslení PDF).
const VOUCHER_SCRUB = [/em_mock_\d+/g,/gift-voucher:manual:\S*/g, /-[0-9a-f]{8}\.pdf/g, /Kdy: [^\n]*/g, /token=[0-9a-f]{32}/g, /X-Amz-(Date|Signature)=[^&"]*/g]
// PDF poukazu kreslí Rust službou obchodu, Medusa v procesu (bajty hlídá pdf-copies-check).
const PDF_RENDER = [/^\/api\/internal\/pdf\/render/]
const codeIds = (v) => (v?.code ? { CODE: v.code, CODEF: `${v.code.slice(0, 4)}-${v.code.slice(4)}`, CODES: `${v.code.slice(0, 4)} ${v.code.slice(4)}` } : {})
const voucherOf = (res) => (Array.isArray(res) ? res.map((r) => r.body?.gift_voucher).find(Boolean) : res?.body?.gift_voucher)
const issueVoucher = async ({ api, prefix }, extra = {}) =>
  ok(await api("POST", "/admin/gift-vouchers", { kind: "physical", value: 1500, buyer_name: `${prefix} Kupující`, payment: "cash", paid: true, send: false, ...extra }), "poukaz").gift_voucher
const dropVouchers = async ({ api, prefix, db }) => {
  // Poukazy modul neumí smazat přes API — přípravek se uklidí přímo (jen řádky s předponou).
  const r = await db.query("select id, code from gift_voucher where buyer_name like $1", [`${prefix}%`])
  for (const v of r.rows) {
    await api("POST", `/admin/gift-vouchers/${v.id}/actions`, { action: "cancel" })
  }
}

export const scenarios5 = [
  // ── výprodeje ──────────────────────────────────────────────────────────────
  {
    area: "vyprodeje",
    name: "výprodej: založit (výrobky, 25 %, na čas)",
    fixture: async (a) => ({ product: await publishedProduct(a) }),
    scrub: SIG,
    ignoreKeys: ["sig"],
    action: ({ api, fx, prefix }) =>
      api("POST", "/admin/workbench/vyprodeje", { title: ` ${prefix} letní `, type: "time", percent: 25, starts_at: "2026-01-01T00:00:00.000Z", ends_at: "2030-12-31", product_ids: [fx.product.id] }),
    cleanup: cleanupVyprodej,
  },
  {
    area: "vyprodeje",
    name: "výprodej: do vyprodání bez skladu → 400 a ceník pryč",
    fixture: async (a) => ({ product: await publishedProduct(a) }),
    ignoreTables: ERR,
    scrub: KDY,
    action: ({ api, fx, prefix }) => api("POST", "/admin/workbench/vyprodeje", { title: `${prefix} sklad`, type: "stock", percent: 30, product_ids: [fx.product.id] }),
    cleanup: cleanupVyprodej,
  },
  {
    area: "vyprodeje",
    name: "výprodej: úprava (sleva, název, vypnout, vyřadit výrobek)",
    fixture: vyprodejFixture,
    scrub: SIG,
    ignoreKeys: ["sig"],
    action: async ({ api, fx, prefix }) => [
      await api("POST", `/admin/workbench/vyprodeje/${fx.vyprodej.id}`, { percent: 35, title: `${prefix} zimní II` }),
      await api("POST", `/admin/workbench/vyprodeje/${fx.vyprodej.id}`, { enabled: false }),
      await api("POST", `/admin/workbench/vyprodeje/${fx.vyprodej.id}`, { enabled: true, remove_product_ids: [fx.product.id] }),
    ],
    cleanup: cleanupVyprodej,
  },
  {
    area: "vyprodeje",
    name: "výprodej: smazat (+ neexistující)",
    fixture: vyprodejFixture,
    scrub: SIG,
    action: async ({ api, fx }) => [await api("DELETE", `/admin/workbench/vyprodeje/${fx.vyprodej.id}`), await api("DELETE", "/admin/workbench/vyprodeje/plist_nope")],
    cleanup: cleanupVyprodej,
  },
  {
    area: "vyprodeje",
    name: "výprodej: úprava neexistujícího → 404",
    ignoreTables: ERR,
    scrub: KDY,
    action: ({ api }) => api("POST", "/admin/workbench/vyprodeje/plist_nope", { percent: 10 }),
  },
  {
    area: "vyprodeje",
    name: "výprodej: neplatné tělo → Medusa",
    errorAlarms: true,
    action: ({ api }) => api("POST", "/admin/workbench/vyprodeje", { title: "x", type: "time", percent: 95, product_ids: ["a"] }),
  },

  // ── dárkové poukazy ────────────────────────────────────────────────────────
  {
    area: "poukazy",
    name: "poukaz: vystavit fyzický, hotově zaplacený (slevový kód)",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    extraIds: ({ res }) => codeIds(voucherOf(res)),
    action: ({ api, prefix }) => api("POST", "/admin/gift-vouchers", { kind: "physical", value: "1200", buyer_name: ` ${prefix} Jana `, buyer_phone: " ", dedication: "Pro radost", payment: "cash" }),
    cleanup: dropVouchers,
  },
  {
    area: "poukazy",
    name: "poukaz: vystavit elektronický, převodem zaplacený → e-mail s PDF",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    extraIds: ({ res }) => codeIds(voucherOf(res)),
    action: ({ api, prefix }) =>
      api("POST", "/admin/gift-vouchers", { kind: "electronic", value: 2000, valid_until: "2027-06-30", recipient_name: "Eva", recipient_email: `${prefix}@obdarovany.test`, buyer_name: `${prefix} Petr`, buyer_email: `${prefix}@kupujici.test`, payment: "transfer", paid: true, send: true }),
    cleanup: dropVouchers,
  },
  {
    area: "poukazy",
    name: "poukaz: vystavit nezaplacený (převodem) + platnost v minulosti → 400",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    ignoreTables: ERR,
    extraIds: ({ res }) => codeIds(voucherOf(res)),
    action: async ({ api, prefix }) => [
      await api("POST", "/admin/gift-vouchers", { kind: "physical", value: 500, buyer_name: `${prefix} Karel`, payment: "transfer", paid: false }),
      await api("POST", "/admin/gift-vouchers", { kind: "physical", value: 500, valid_until: "2020-01-01", buyer_name: `${prefix} Karel`, payment: "cash" }),
    ],
    cleanup: dropVouchers,
  },
  {
    area: "poukazy",
    name: "poukaz: neplatné tělo / ComGate → Medusa",
    errorAlarms: true,
    cut: true,
    action: async ({ api }) => [await api("POST", "/admin/gift-vouchers", { kind: "electronic", value: 50, buyer_name: "x", payment: "cash" })],
  },
  {
    area: "poukazy",
    name: "poukaz: úprava údajů a platnosti",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    fixture: async (a) => ({ voucher: await issueVoucher(a) }),
    extraIds: ({ fx }) => codeIds(fx.voucher),
    action: async ({ api, fx, prefix }) => [
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}`, { recipient_name: "Marie", dedication: "", buyer_email: `${prefix}@k.test`, valid_until: "2028-02-29", note: " pozn " }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}`, { kind: "electronic", buyer_email: null }),
      await api("POST", "/admin/gift-vouchers/gv_nope", { note: "x" }),
    ],
    ignoreTables: ERR,
    cleanup: dropVouchers,
  },
  {
    area: "poukazy",
    name: "poukaz: uplatnit, vrátit uplatnění, přečerpat → 400",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    ignoreTables: ERR,
    fixture: async (a) => ({ voucher: await issueVoucher(a) }),
    extraIds: ({ fx }) => codeIds(fx.voucher),
    action: async ({ api, fx }) => {
      const r1 = await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "redeem", amount: "400", note: "na pultu" })
      const red = r1.body?.gift_voucher?.redemptions?.[0]?.id
      return [
        r1,
        await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "redeem", amount: 5000 }),
        await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "reverse", redemption_id: red, note: "omyl" }),
        await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "reverse", redemption_id: red }),
        await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "reverse", redemption_id: "gvr_nope" }),
      ]
    },
    cleanup: dropVouchers,
  },
  {
    area: "poukazy",
    name: "poukaz: nezaplaceno, zaplaceno, zrušit, obnovit",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    ignoreTables: ERR,
    fixture: async (a) => ({ voucher: await issueVoucher(a) }),
    extraIds: ({ fx }) => codeIds(fx.voucher),
    action: async ({ api, fx }) => [
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "mark_unpaid" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "send" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "mark_paid", method: "transfer", send: false }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "mark_paid", method: "cash" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "cancel" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "restore" }),
    ],
    cleanup: dropVouchers,
  },
  {
    area: "poukazy",
    name: "poukaz: poslat e-mailem jinam, vrátit peníze hotově",
    scrub: VOUCHER_SCRUB,
    ignoreCalls: PDF_RENDER,
    ignoreTables: ERR,
    fixture: async (a) => ({ voucher: await issueVoucher(a, { kind: "electronic", recipient_email: `${a.prefix}@o.test` }) }),
    extraIds: ({ fx }) => codeIds(fx.voucher),
    action: async ({ api, fx, prefix }) => [
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "send", to: `${prefix}@jinam.test` }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "refund", note: "nechce" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "refund" }),
      await api("POST", `/admin/gift-vouchers/${fx.voucher.id}/actions`, { action: "restore" }),
    ],
    cleanup: dropVouchers,
  },
]

// ── texty obchodu (`/admin/texty`) ────────────────────────────────────────────
// Přípravek si zapamatuje uložené texty a úklid je vrátí (zapisuje se do obchodu).
const textyFixture = async ({ db }) => ({ before: (await db.query("select id, metadata from store where deleted_at is null order by created_at limit 1")).rows[0] })
const textyCleanup = async ({ db, fx }) => {
  if (fx?.before) await db.query("update store set metadata = $2 where id = $1", [fx.before.id, fx.before.metadata])
}
scenarios5.push(
  {
    area: "texty",
    name: "texty obchodu: přepsat dvě věty, vypnout jednu",
    fixture: textyFixture,
    action: ({ api, prefix }) =>
      api("POST", "/admin/texty", { texty: { "produkt.cekani": ` ${prefix} — čeká se asi týden. `, "zakazka.panel_zaloha": `Záloha {{procento}} % (${prefix})` }, vypnute: { "produkt.recenze_pravidla": true } }),
    cleanup: textyCleanup,
  },
  {
    area: "texty",
    name: "texty obchodu: stejné znění znovu (bez razítka změny)",
    fixture: async (a) => {
      const fx = await textyFixture(a)
      ok(await a.api("POST", "/admin/texty", { texty: { "produkt.cekani": `${a.prefix} stejné` } }), "první")
      return fx
    },
    action: ({ api, prefix }) => api("POST", "/admin/texty", { texty: { "produkt.cekani": `  ${prefix} stejné ` } }),
    cleanup: textyCleanup,
  },
  {
    area: "texty",
    name: "texty obchodu: bez povinné značky / neznámý klíč → Medusa",
    errorAlarms: true,
    cut: true,
    action: async ({ api }) => [
      await api("POST", "/admin/texty", { texty: { "zakazka.panel_zaloha": "Záloha bez procent" } }),
      await api("POST", "/admin/texty", { texty: { "neznamy.klic": "x" } }),
    ],
  },
)

// ── kurzy: termín, zpráva účastníkům, rezervace ───────────────────────────────
const termFixture = async ({ api, prefix }) => {
  const t = ok(await api("POST", "/admin/courses/terms", { title: `${prefix} Točení`, location: "Dílna", starts_at: "2027-03-06T09:00:00.000Z", capacity: 4, price_single: 1200, price_two: 2200, status: "published" }), "termín").term
  const r1 = ok(await api("POST", `/admin/courses/terms/${t.id}/reservations`, { name: "Jana Účastnice", party_size: 2, email: `${prefix}@kurz.test`, phone: "777 000 111" }), "rezervace 1")
  ok(await api("POST", `/admin/courses/terms/${t.id}/reservations`, { name: "Bez E-mailu", party_size: 1, phone: "602 000 000" }), "rezervace 2")
  return { term: t, reservation: r1.reservation }
}
const dropTerm = async ({ db, prefix }) => {
  await db.query("update course_term set deleted_at = now() where title like $1", [`${prefix}%`])
}
scenarios5.push(
  {
    area: "kurzy",
    name: "kurz: úprava termínu (kapacita nahoru, cena, poznámka, stav)",
    fixture: termFixture,
    action: async ({ api, fx }) => [
      await api("PATCH", `/admin/courses/terms/${fx.term.id}`, { capacity: 6, price_single: 1350.5, note: "  Vezměte zástěru ", volume_pricing_enabled: false, price_child: 600, child_max_age: 12 }),
      await api("PATCH", `/admin/courses/terms/${fx.term.id}`, { capacity: 2 }),
      await api("PATCH", `/admin/courses/terms/${fx.term.id}`, { status: "draft", title: " Točení II ", price_two: null, duration_minutes: 120 }),
      await api("PATCH", "/admin/courses/terms/nope", { note: "x" }),
    ],
    ignoreTables: ERR,
    scrub: KDY,
    cleanup: dropTerm,
  },
  {
    area: "kurzy",
    name: "kurz: zpráva účastníkům (+ zrušený termín)",
    scrub: [/em_mock_\d+/g, /token=[0-9a-f]{32}/g],
    fixture: termFixture,
    action: async ({ api, fx, prefix }) => [
      await api("POST", `/admin/courses/terms/${fx.term.id}/message`, { message: "  Začínáme o půl hodiny později. ", subject: null, idempotency_key: `${prefix}dav1` }),
      await api("POST", `/admin/courses/terms/${fx.term.id}/message`, { message: "Znovu", subject: " Změna ", idempotency_key: `${prefix}dav2` }),
    ],
    cleanup: dropTerm,
  },
  {
    area: "kurzy",
    name: "kurz: rezervace — poznámka, zaplaceno na místě, zpět",
    fixture: termFixture,
    action: async ({ api, fx }) => [
      await api("PATCH", `/admin/courses/reservations/${fx.reservation.id}`, { note: "  přijde dřív " }),
      await api("PATCH", `/admin/courses/reservations/${fx.reservation.id}`, { payment_status: "paid" }),
      await api("PATCH", `/admin/courses/reservations/${fx.reservation.id}`, { payment_status: "pending", note: "" }),
      await api("PATCH", `/admin/courses/reservations/${fx.reservation.id}`, {}),
    ],
    cleanup: dropTerm,
  },
  {
    area: "kurzy",
    name: "kurz: neplatná úprava / zpráva → Medusa",
    errorAlarms: true,
    cut: true,
    action: async ({ api }) => [
      await api("PATCH", "/admin/courses/terms/nope", { capacity: 0 }),
      await api("POST", "/admin/courses/terms/nope/message", { message: "ab", idempotency_key: "x" }),
    ],
  },
)

// ── zakázky: akce výroby ──────────────────────────────────────────────────────
// Přípravek: kopie zakázky jedné objednávky v dané fázi (nové id, ať strany nesdílí
// řádek), fáze obchodu vrácená na „Přijato“. Akce posílá `production_order_id`.
const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ulid = () => Array.from({ length: 26 }, (_, i) => CROCK[i === 0 ? 0 : Math.floor(Math.random() * 32)]).join("")
const MTO_ORDER = "order_01M92ZRCRYXMCRSV6S0M9ABHFP"
const mtoFixture = (stage, extra = "") => async ({ db }) => {
  // Jedna živá zakázka na řádek objednávky (unikátní index) — původní se na chvíli schová.
  const base = (await db.query("select id from production_order where order_id = $1 order by created_at limit 1", [MTO_ORDER])).rows[0]
  await db.query("update production_order set deleted_at = now() where id = $1", [base.id])
  const id = ulid()
  const cols = (await db.query("select column_name from information_schema.columns where table_name = 'production_order' and column_name not in ('id','stage','created_at','updated_at','deleted_at')")).rows.map((r) => `"${r.column_name}"`)
  await db.query(`insert into production_order (id, stage, created_at, updated_at, ${cols.join(",")}) select $1, $2, now(), now(), ${cols.join(",")} from production_order where id = $3`, [id, stage, base.id])
  if (extra) await db.query(`update production_order set ${extra} where id = $1`, [id])
  await db.query("update merchant_order_state set stage = 'received', stage_history = '[]'::jsonb, stage_changed_by = null where order_id = $1", [MTO_ORDER])
  return { po: id }
}
const dropPo = async ({ db, fx }) => {
  if (fx?.po) await db.query("update production_order set deleted_at = now() where id = $1", [fx.po])
  await db.query("update production_order set deleted_at = null where order_id = $1 and id = (select id from production_order where order_id = $1 order by created_at limit 1)", [MTO_ORDER])
}
// Otisk PDF potvrzení: text se liší jen časem „potvrzena“ přípravku (ověřeno textem PDF).
const MTO_SCRUB = [/[0-9a-f]{64}/g, /em_mock_\d+/g,/surcharge:\S+:\d{4}-\d{2}-\d{2}T[^"]*/g, /Kdy: [^\n]*/g, /-[0-9a-f]{8}\.pdf/g, /X-Amz-(Date|Signature)=[^&"]*/g]
const act = (fx, body) => ({ production_order_id: fx.po, ...body })
scenarios5.push(
  {
    area: "zakazky",
    name: "zakázka: potvrdit zadání (termín, poznámka) → Zpracovává se + e-mail",
    scrub: MTO_SCRUB,
    fixture: mtoFixture("specification_pending"),
    action: async ({ api, fx }) => [
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "confirm_specification", estimated_completion_at: "2027-02-01", internal_note: "  glazura modrá " })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "confirm_specification" })),
    ],
    ignoreTables: ERR,
    cleanup: dropPo,
  },
  {
    area: "zakazky",
    name: "zakázka: poznámka, příplatek (+ kolekce doplatku), oznámit příplatek",
    scrub: MTO_SCRUB,
    fixture: mtoFixture("confirmed"),
    action: async ({ api, fx }) => [
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "set_internal_note", internal_note: " vypálit dvakrát " })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "adjust_surcharge", surcharge: 150.555 })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "notify_surcharge", reason: " větší rozměr " })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "adjust_surcharge", surcharge: -5 })),
    ],
    ignoreTables: ERR,
    settle: 5000,
    cleanup: dropPo,
  },
  {
    area: "zakazky",
    name: "zakázka: posunout termín, dokončit výrobu (potvrzení v PDF)",
    scrub: MTO_SCRUB,
    ignoreCalls: [/^\/api\/internal\/pdf\/render/],
    fixture: mtoFixture("in_production", "estimated_completion_at = '2027-01-10T00:00:00Z'"),
    action: async ({ api, fx }) => [
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "announce_delay", estimated_completion_at: "2027-03-15", delay_reason: "pec v opravě" })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "announce_delay", estimated_completion_at: "2020-01-01" })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "complete_production" })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, act(fx, { action: "complete_production" })),
    ],
    ignoreTables: ERR,
    settle: 8000,
    cleanup: dropPo,
  },
  {
    area: "zakazky",
    name: "zakázka: neznámá zakázka → 404, neznámá akce → Medusa",
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api }) => [
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/actions`, { action: "set_internal_note", production_order_id: "nope" }),
      await api("POST", "/admin/made-to-order/orders/order_nope/actions", { action: "set_internal_note" }),
    ],
  },
)
scenarios5.push(
  {
    area: "zakazky",
    name: "zakázka: nový zápis dílny (interní, pro zákazníka s fotkou → e-mail)",
    scrub: MTO_SCRUB,
    fixture: mtoFixture("in_production"),
    action: async ({ api, fx }) => [
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/notes`, act(fx, { text: "  jen pro dílnu  " })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/notes`, act(fx, { text: "Vypáleno, zítra glazura.", image_url: "https://img.test/zakazka.jpg", visible_to_customer: true })),
      await api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/notes`, act(fx, { image_url: "https://img.test/jen-fotka.jpg" })),
    ],
    cleanup: async (a) => {
      await a.db.query("delete from production_note where production_order_id = $1", [a.fx?.po])
      await dropPo(a)
    },
  },
  {
    area: "zakazky",
    name: "zakázka: prázdný zápis → Medusa",
    errorAlarms: true,
    action: ({ api }) => api("POST", `/admin/made-to-order/orders/${MTO_ORDER}/notes`, { text: "  " }),
  },
)
scenarios5.push(
  {
    area: "zakazky",
    name: "zakázka: výrobní profil výrobku (založit, upravit s provedením, smazat)",
    // Profil se v téže akci smaže natvrdo — v rozdílu DB není, id se mapuje z odpovědi.
    extraIds: ({ res }) => ({ PROFILE: res?.[0]?.body?.product?.profile?.id }),
    fixture: async (a) => ({ product: await publishedProduct(a) }),
    action: async ({ api, fx }) => [
      await api("PATCH", `/admin/made-to-order/products/${fx.product.id}`, { enabled: true, specification_prompt: "  Napište rozměr  ", default_deposit_percentage: 30 }),
      await api("PATCH", `/admin/made-to-order/products/${fx.product.id}`, { production_time_min_days: 7, production_time_max_days: 21, allow_full_prepayment: false, variants: [{ variant_id: fx.product.variants[0].id, deposit_percentage_override: 40 }] }),
      await api("DELETE", `/admin/made-to-order/products/${fx.product.id}`),
      await api("DELETE", `/admin/made-to-order/products/${fx.product.id}`),
    ],
    cleanup: async (a) => {
      await a.db.query("delete from variant_production_profile where variant_id = any($1)", [(a.fx?.product?.variants ?? []).map((v) => v.id)])
      await dropProducts(a)
    },
  },
  {
    area: "zakazky",
    name: "zakázka: profil se zálohou mimo 1–50 % → Medusa",
    errorAlarms: true,
    cut: true,
    action: ({ api }) => api("PATCH", "/admin/made-to-order/products/prod_nope", { default_deposit_percentage: 80 }),
  },
)
