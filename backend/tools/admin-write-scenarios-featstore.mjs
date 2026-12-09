// Scénáře dílu „feat-store“ pro `admin-write-check.mjs`: zápisy účtu zákazníka (oblíbené,
// profilová fotka — Store API strany přes `storeCall`), štítky bez objednávky (podání u ČP
// přes mock nAPI, prázdný štítek, hledání Balíkovny — jen se stackem `--carriers`), poptávka →
// objednávka a cena po domluvě s výměnou dopravy. Tvar jako `admin-write-scenarios.mjs`.
//
// Přípravky jsou pro každou stranu vlastní (zákazník s e-mailem podle předpony, poptávka,
// `request_key` štítku); sdílenou objednávku zakázky (`MTO_ORDER`) úklid vrátí do původního stavu.

import { storeCall } from "./admin-write-scenarios-edits.mjs"

const MOCK = process.argv.find((a) => a.startsWith("--mock="))?.split("=").slice(1).join("=") ?? process.env.AW_MOCK ?? "http://127.0.0.1:9317"
const MEDUSA = process.argv.find((a) => a.startsWith("--a="))?.split("=").slice(1).join("=") ?? process.env.MEDUSA_URL ?? "http://localhost:9316"
const mockReplies = (list) => fetch(`${MOCK}/__mock/replies`, { method: "POST", body: JSON.stringify(list) })

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}
const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ulid = () => Array.from({ length: 26 }, (_, i) => CROCK[i === 0 ? 0 : Math.floor(Math.random() * 32)]).join("")
// Alarm z chyby Medusa podruhé neposílá (sloučení) — u chybových scénářů se zvonek nesrovnává.
const ERR = ["notification"]
// Čas v textu alarmu provozní hlídky.
const KDY = /Kdy: [^\n"]*/g
/** Chvíle mezi chybami (alarm hlídky doběhne); z výsledků se vyfiltruje. */
const pause = () => new Promise((r) => setTimeout(r, 600)).then(() => undefined)

/** Zákazník s účtem (přes Medusu) → token přihlášení. */
async function customer(prefix) {
  const email = `${prefix}@ucet.test`
  const reg = await (await fetch(`${MEDUSA}/auth/customer/emailpass/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "secret123" }) })).json()
  ok(await storeCall(MEDUSA, "POST", "/store/customers", { email, first_name: "Rs", last_name: "Účet" }, reg.token), "zákazník")
  const login = await (await fetch(`${MEDUSA}/auth/customer/emailpass`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "secret123" }) })).json()
  return { token: login.token, email }
}

export const featStoreScenarios = []

// ── oblíbené ───────────────────────────────────────────────────────────────────
const MISKA = "variant_01M915GZTP0Y01GFDBSARQKDGG"
const KRMITKO = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"
const JWT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g
featStoreScenarios.push(
  {
    area: "wishlist",
    name: "oblíbené: založit, přidat, chyby, odebrat, sdílet a přečíst",
    fixture: async ({ api, prefix }) => {
      const c = await customer(prefix)
      // Výrobek mimo prodejní kanál obchodu (varianta „není v kanálu“).
      const p = ok(await api("POST", "/admin/products", { title: `${prefix} Mimo kanál`, status: "published", options: [{ title: "Velikost", values: ["Jedna"] }], variants: [{ title: "Jedna", options: { Velikost: "Jedna" }, prices: [{ currency_code: "czk", amount: 100 }] }] }), "výrobek").product
      return { ...c, product: p.id, variant: p.variants[0].id }
    },
    action: async ({ base, fx }) => {
      const t = fx.token
      const out = [
        await storeCall(base, "POST", "/store/customers/me/wishlists/items", { variant_id: MISKA }, t),
        await storeCall(base, "DELETE", "/store/customers/me/wishlists/items/xyz", undefined, t),
        await storeCall(base, "POST", "/store/customers/me/wishlists/share", {}, t),
        await storeCall(base, "POST", "/store/customers/me/wishlists", {}, t),
        await storeCall(base, "POST", "/store/customers/me/wishlists", {}, t),
        await storeCall(base, "POST", "/store/customers/me/wishlists/items", {}, t),
        await storeCall(base, "POST", "/store/customers/me/wishlists/items", { variant_id: "variant_neni" }, t),
        await storeCall(base, "POST", "/store/customers/me/wishlists/items", { variant_id: fx.variant }, t),
        await storeCall(base, "POST", "/store/customers/me/wishlists/items", { variant_id: MISKA }, t),
        await storeCall(base, "POST", "/store/customers/me/wishlists/items", { variant_id: MISKA, extra: 1 }, t),
      ]
      const item = out[8].body?.wishlist?.items?.[0]?.id
      out.push(await storeCall(base, "POST", "/store/customers/me/wishlists/items", { variant_id: KRMITKO }, t))
      out.push(await storeCall(base, "DELETE", "/store/customers/me/wishlists/items/neni", undefined, t))
      out.push(await storeCall(base, "DELETE", `/store/customers/me/wishlists/items/${item}`, undefined, t))
      out.push(await storeCall(base, "DELETE", `/store/customers/me/wishlists/items/${item}`, undefined, t))
      out.push(await storeCall(base, "POST", "/store/customers/me/wishlists/items", { variant_id: MISKA }, t))
      const share = await storeCall(base, "POST", "/store/customers/me/wishlists/share", {}, t)
      out.push(share)
      out.push(await storeCall(base, "GET", `/store/wishlists/${share.body?.token}`))
      out.push(await storeCall(base, "GET", "/store/customers/me/wishlists", undefined, t))
      out.push(await storeCall(base, "POST", "/store/customers/me/wishlists", {}))
      return out
    },
    scrub: [JWT, KDY],
    sortArrays: ["items"],
    ignoreTables: ERR,
    cleanup: async ({ api, fx }) => {
      if (fx.product) await api("DELETE", `/admin/products/${fx.product}`)
    },
  },
)

// ── profilová fotka ────────────────────────────────────────────────────────────
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5e2a3d10000000049454e44ae426082", "hex")
const JPG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex")
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([20, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(8)])
featStoreScenarios.push({
  area: "photo",
  name: "fotka zákazníka: chyby, nahrát, vyměnit, příliš velká, 413, smazat",
  fixture: async ({ prefix }) => {
    const c = await customer(prefix)
    // Alarm dne (400 na této cestě): několik chyb akce nad novým klíčem — souběžné zvonky Medusy
    // narazí na jedinečný klíč a řádek fronty `alarm:ve-fronte` náhodně chybí (README „awcfix“).
    // Chyba předem přes Medusu: klíč dne existuje pro obě strany (jako `warmAlarm`).
    await storeCall(MEDUSA, "POST", "/store/customers/me/photo", { data: "   " }, c.token)
    return c
  },
  action: async ({ base, fx }) => {
    const t = fx.token
    const post = (data) => storeCall(base, "POST", "/store/customers/me/photo", data === undefined ? {} : { data }, t)
    return [
      await storeCall(base, "DELETE", "/store/customers/me/photo", undefined, t),
      await post(),
      await post("   "),
      await post("aGVsbG8="),
      await post(42),
      await post(`data:image/png;base64,${PNG.toString("base64")}`),
      await storeCall(base, "GET", "/store/customers/me/photo", undefined, t),
      await post(` ${JPG.toString("base64").replace(/=+$/, "")}\n`),
      await post(WEBP.toString("base64url")),
      await post("A".repeat(1_500_000)),
      await post("A".repeat(2_200_000)),
      await storeCall(base, "DELETE", "/store/customers/me/photo", undefined, t),
      await storeCall(base, "GET", "/store/customers/me/photo", undefined, t),
      await storeCall(base, "POST", "/store/customers/me/photo", { data: PNG.toString("base64") }),
    ]
  },
  scrub: [/profil-[0-9A-HJKMNP-TV-Z]{26}\.(png|jpg|webp)/g, KDY],
  ignoreTables: ERR,
})

// ── štítky bez objednávky (nAPI přes mock) ─────────────────────────────────────
const label = (api, body) => api("POST", "/admin/shipping-labels", body)
const recipient = (prefix, extra = {}) => ({ name: "Jana Nováková", street: "Lipová 12", city: "Opava", postal_code: "74601", phone: "777 123 456", email: `${prefix}@prijemce.test`, ...extra })
const labelCommon = {
  area: "stitky",
  needs: "carriers",
  settle: 4000,
  // VS dobírky štítku = 9 + vteřiny.
  scrub: [/\b9\d{9}\b/g, /Stitek-[a-z0-9-]+-[0-9A-HJKMNP-TV-Z]{6}\.pdf/g, KDY],
  ignoreCalls: [/^\/api\/internal\/pdf\/render/],
  ignoreTables: ERR,
}
featStoreScenarios.push(
  {
    ...labelCommon,
    name: "štítek: na adresu, 1 balík, e-mail příjemci; znovu týž klíč = uložený",
    action: async ({ api, prefix }) => {
      const body = { request_key: `${prefix}-k1`, recipient: recipient(prefix), parcels: [{ size: "M", weight_kg: "2.5" }] }
      return [await label(api, body), await label(api, body)]
    },
  },
  {
    ...labelCommon,
    name: "štítek: 3 balíky, firma, křehké, dobírka, hodnota (PDF po balících)",
    action: async ({ api, prefix }) => [
      await label(api, {
        request_key: `${prefix}-k2`,
        recipient: recipient(prefix, { company: "Keramika s.r.o.", name: "Petr", postal_code: "746 01" }),
        fragile: true,
        cod_amount: "1500",
        declared_value: 2000.4,
        parcels: [{ size: "L", weight_kg: 4.2 }, { size: "S", weight_kg: "1,5".replace(",", ".") }, { size: "XL", weight_kg: 12 }],
      }),
    ],
  },
  {
    ...labelCommon,
    name: "štítek: Balíkovna (výdejna), bez telefonu, dobírka jen s udanou cenou z dobírky",
    action: async ({ api, prefix }) => [
      await label(api, {
        request_key: `${prefix}-k3`,
        service: "NB",
        recipient: recipient(prefix, { phone: "", street: "", city: "", postal_code: "" }),
        point: { zip: "11000", name: "Praha 1", address: "Jindřišská 14, 110 00 Praha" },
        parcels: [{ size: "S", weight_kg: 1 }],
      }),
    ],
  },
  {
    ...labelCommon,
    name: "štítek: odmítnutí pošty (200 s kódy, HTTP 400, bez čísla) a rozpracovaný klíč = 409",
    fixture: async ({ db, prefix }) => {
      await db.query(
        `insert into shipping_label (id, kind, state, request_key, title, data, created_at, updated_at) values ($1, 'post', 'sending', $2, 'Rozpracovaný', '{}'::jsonb, now(), now())`,
        [ulid(), `${prefix}-sending`],
      )
      return {}
    },
    action: async ({ api, prefix }) => [
      await label(api, { request_key: `${prefix}-r1`, recipient: recipient(prefix), parcels: [{ size: "M", weight_kg: 13.13 }] }),
      await label(api, { request_key: `${prefix}-r2`, recipient: recipient(prefix, { email: "" }), parcels: [{ size: "M", weight_kg: 14.14 }] }),
      await label(api, { request_key: `${prefix}-r3`, recipient: recipient(prefix), parcels: [{ size: "M", weight_kg: 15.15 }] }),
      await label(api, { request_key: `${prefix}-r4`, recipient: recipient(prefix), parcels: [{ size: "M", weight_kg: 16.16 }] }),
      await label(api, { request_key: `${prefix}-sending`, recipient: recipient(prefix), parcels: [{ size: "M", weight_kg: 1 }] }),
    ],
  },
  {
    ...labelCommon,
    name: "štítek: chyby formuláře (typy, rozsahy, superRefine, Balíkovna)",
    action: async ({ api, prefix }) => [
      await label(api, {}),
      await label(api, { request_key: "kratky", recipient: {}, parcels: [] }),
      await label(api, { request_key: `${prefix}-e1`, recipient: recipient(prefix, { postal_code: "12", street: "Lipová", email: "spatny@" }), parcels: [{ size: null, weight_kg: 0 }, { size: "S", weight_kg: 60 }] }),
      await label(api, { request_key: `${prefix}-e2`, recipient: recipient(prefix), cod_amount: 12.5, parcels: [{ size: "M", weight_kg: 1 }] }),
      await label(api, { request_key: `${prefix}-e3`, recipient: recipient(prefix), service: "XX", fragile: "ano", parcels: "x" }),
      await label(api, { request_key: `${prefix}-e4`, service: "NB", fragile: true, cod_amount: 100, recipient: { name: "", company: "", email: "" }, parcels: [{ size: "M", weight_kg: 1 }, { size: "M", weight_kg: 1 }] }),
      await label(api, { request_key: `${prefix}-e5`, recipient: recipient(prefix, { name: "x".repeat(130) }), declared_value: -5, parcels: [{ size: "XXL", weight_kg: "abc" }] }),
      await label(api, { request_key: `${prefix}-e6`, recipient: recipient(prefix, { phone: "", email: "" }), parcels: [1, 2, 3, 4, 5, 6] }),
    ],
  },
  {
    ...labelCommon,
    name: "prázdný štítek: na adresu, Balíkovna 3 ks, chyby",
    // Chyby proložené úspěchy: souběžné alarmy hlídky o týž klíč zvonku Medusa slučuje náhodně
    // (souběh na jedinečném `idempotency_key`), po sobě je zařadí všechny — jako Rust.
    action: async ({ api }) => [
      await api("POST", "/admin/shipping-labels/blank", {}),
      await api("POST", "/admin/shipping-labels/blank", { parcels: [{ size: "M", weight_kg: 2.5 }], fragile: true }),
      await api("POST", "/admin/shipping-labels/blank", { parcels: Array.from({ length: 21 }, () => ({ weight_kg: 0 })) }),
      await api("POST", "/admin/shipping-labels/blank", { service: "NB", parcels: [{}, { weight_kg: "1.25" }, { size: "XL" }] }),
      await api("POST", "/admin/shipping-labels/blank", { parcels: [{ size: "Q" }], service: null }),
    ],
    scrub: [...labelCommon.scrub, KDY],
  },
  {
    ...labelCommon,
    name: "výdejny Balíkovny: hledání v seznamu pošty",
    fixture: async () => {
      await mockReplies([
        {
          route: "GET /ext/b2c.cpost.cz/locations/api/points",
          status: 200,
          body: [
            { zip: "39701", name: "Písek 1", address: "Žižkova třída 270/2 , Budějovické Předměstí, 39701, Písek", subtype: "POSTA", municipality_name: "Písek" },
            { zip: "39701", name: "Písek - Albert", address: "Nádražní 1, 39701, Písek", subtype: "BALIKOVNA", municipality_name: "Písek" },
            { zip: 39702, name: "Písek box", address: "U Výstaviště 2, 39702 Písek", subtype: "BOX", municipality_name: "Písek" },
            { zip: "11000", name: "Praha 1", address: "Jindřišská 14, 11000, Praha", subtype: "POSTA", municipality_name: "Praha" },
            { zip: "11000", name: "Praha 1 - Čtyřlístek", address: "Václavské náměstí 1, 11000, Praha", subtype: "PARTNER", municipality_name: "Praha" },
            { zip: "1100", name: "Chybné PSČ" },
            { zip: "12000", name: "Praha 2", address: "Vinohradská 1, 12000, Praha", subtype: "DEPO", municipality_name: "Praha" },
          ],
        },
      ])
      return {}
    },
    // Seznam si obě strany drží 12 h v paměti — kdo se ptal dřív, nevolá znovu.
    ignoreCalls: [/^\/ext\/b2c\.cpost\.cz\//],
    action: async ({ api }) => [
      await api("GET", "/admin/shipping-labels/points?q=pisek"),
      await api("GET", "/admin/shipping-labels/points?q=397%2002"),
      await api("GET", "/admin/shipping-labels/points?q=Praha%201"),
      await api("GET", "/admin/shipping-labels/points?q=praha"),
      await api("GET", "/admin/shipping-labels/points?q=p"),
      await api("GET", "/admin/shipping-labels/points"),
      await api("GET", "/admin/shipping-labels/points?q=nic%20takoveho"),
    ],
  },
)

// ── cena po domluvě s výměnou dopravy ───────────────────────────────────────────
const MTO_ORDER = "order_01M92ZRCRYXMCRSV6S0M9ABHFP"
const SO_FRAGILE = "so_01M915GZCMP1G8JZ8YM6WQ5EBA"
const SO_PICKUP = "so_01M915GZ3KPC0N2T89EE11HAMC"
const SO_BALIKOVNA = "so_01M915GZAJ8WQK58XVRW0CFFCK"
const MTO_SCRUB = [/faktura-\d+-[0-9A-Z]{26}/g, /[0-9a-f]{64}/g, /em_mock_\d+/g, /Kdy: [^\n]*/g, /-[0-9a-f]{8}\.pdf/g, /X-Amz-(Date|Signature)=[^&"]*/g, /token=[0-9a-f]{32}/g, /MOCK-\d{4}-[0-9A-Z]{4}/g, /\d{1,2}\. \d{1,2}\. \d{4} v \d{2}:\d{2}/g]

/** Kopie zakázky objednávky v dané fázi + snímek dopravy (úklid ji vrátí). */
const mtoShipFixture = (stage, { dropMethod = false } = {}) => async ({ db }) => {
  const base = (await db.query("select id from production_order where order_id = $1 order by created_at limit 1", [MTO_ORDER])).rows[0]
  await db.query("update production_order set deleted_at = now() where id = $1", [base.id])
  const id = ulid()
  const cols = (await db.query("select column_name from information_schema.columns where table_name = 'production_order' and column_name not in ('id','stage','created_at','updated_at','deleted_at')")).rows.map((r) => `"${r.column_name}"`)
  await db.query(`insert into production_order (id, stage, created_at, updated_at, ${cols.join(",")}) select $1, $2, now(), now(), ${cols.join(",")} from production_order where id = $3`, [id, stage, base.id])
  await db.query("update merchant_order_state set stage = 'received', stage_history = '[]'::jsonb, stage_changed_by = null where order_id = $1", [MTO_ORDER])
  const meta = (await db.query('select metadata from "order" where id = $1', [MTO_ORDER])).rows[0].metadata
  const links = (await db.query("select * from order_shipping where order_id = $1 and deleted_at is null", [MTO_ORDER])).rows
  const methods = (await db.query("select * from order_shipping_method where id = any($1)", [links.map((l) => l.shipping_method_id)])).rows
  if (dropMethod) await db.query("update order_shipping set deleted_at = now() where order_id = $1 and deleted_at is null", [MTO_ORDER])
  return { po: id, meta, links, methods }
}
const dropMtoShip = async ({ db, fx }) => {
  if (fx?.po) {
    await db.query("update production_order set deleted_at = now() where id = $1", [fx.po])
    const pcs = (await db.query("select id from payment_collection where metadata->>'production_order_id' = $1", [fx.po])).rows.map((r) => r.id)
    if (pcs.length) {
      await db.query("delete from order_payment_collection where payment_collection_id = any($1)", [pcs])
      await db.query("update payment_session set deleted_at = now() where payment_collection_id = any($1)", [pcs])
      await db.query("update payment_collection set deleted_at = now() where id = any($1)", [pcs])
    }
  }
  await db.query("update production_order set deleted_at = null where order_id = $1 and id = (select id from production_order where order_id = $1 order by created_at limit 1)", [MTO_ORDER])
  if (fx?.meta) await db.query('update "order" set metadata = $2 where id = $1', [MTO_ORDER, fx.meta])
  // Doprava zpět: nové metody pryč, původní odkazy a data metod jako před scénářem.
  if (fx?.links) {
    const keep = fx.links.map((l) => l.id)
    const extra = (await db.query("select shipping_method_id from order_shipping where order_id = $1 and not (id = any($2))", [MTO_ORDER, keep])).rows.map((r) => r.shipping_method_id)
    await db.query("delete from order_shipping where order_id = $1 and not (id = any($2))", [MTO_ORDER, keep])
    if (extra.length) await db.query("delete from order_shipping_method where id = any($1)", [extra])
    await db.query("update order_shipping set deleted_at = null where id = any($1)", [keep])
    for (const m of fx.methods) await db.query("update order_shipping_method set name = $2, shipping_option_id = $3, data = $4 where id = $1", [m.id, m.name, m.shipping_option_id, m.data])
  }
  await db.query("delete from notification where idempotency_key like 'invoice:%'")
}
const ACT = `/admin/made-to-order/orders/${MTO_ORDER}/actions`
featStoreScenarios.push(
  {
    area: "zakazky-doprava",
    name: "cena po domluvě s výměnou dopravy: křehké, totéž znovu, Balíkovna, neznámá volba, odběr",
    scrub: MTO_SCRUB,
    ignoreCalls: [/^\/api\/internal\/pdf\/render/],
    fixture: mtoShipFixture("specification_pending"),
    action: async ({ api, fx }) => [
      await api("POST", ACT, { production_order_id: fx.po, action: "send_agreed_price", agreed_total: 2400, shipping_total: 129, shipping_option_id: SO_FRAGILE }),
      await api("POST", ACT, { production_order_id: fx.po, action: "send_agreed_price", agreed_total: 2500, shipping_option_id: SO_FRAGILE }),
      await api("POST", ACT, { production_order_id: fx.po, action: "send_agreed_price", agreed_total: 2500, shipping_option_id: SO_BALIKOVNA, deposit_percentage: 40 }),
      await api("POST", ACT, { production_order_id: fx.po, action: "send_agreed_price", agreed_total: 2500, shipping_option_id: "so_neni" }),
      await api("POST", ACT, { production_order_id: fx.po, action: "send_agreed_price", agreed_total: 0, shipping_option_id: SO_PICKUP }),
    ],
    ignoreTables: ERR,
    settle: 8000,
    cleanup: dropMtoShip,
  },
  {
    area: "zakazky-doprava",
    name: "cena po domluvě s výměnou dopravy: objednávka bez dopravy (založí metodu), špatná fáze",
    scrub: MTO_SCRUB,
    ignoreCalls: [/^\/api\/internal\/pdf\/render/],
    fixture: mtoShipFixture("in_production", { dropMethod: true }),
    action: async ({ api, fx }) => [await api("POST", ACT, { production_order_id: fx.po, action: "send_agreed_price", agreed_total: 1800, shipping_option_id: SO_FRAGILE })],
    ignoreTables: ERR,
    settle: 6000,
    cleanup: dropMtoShip,
  },
)

// ── poptávka → objednávka ──────────────────────────────────────────────────────
/** Poptávka ve zvonku (jako ji zakládá `POST /store/commission-inquiries`). */
const inquiryFixture = (extra = {}) => async ({ db, prefix }) => {
  const id = `noti_${ulid()}`
  const inquiry = {
    name: "Jana Poptávková",
    email: `${prefix}@poptavka.test`,
    phone: "777 111 222",
    description: "Velká mísa s motivem",
    dimensions: "30 cm",
    motif: "Kopretiny",
    deadline: null,
    product_title: "Mísa",
    product_handle: "misa",
    photo_urls: ["https://img.example.test/a.jpg", "https://img.example.test/b.jpg"],
    photos_failed: 0,
    received_at: new Date().toISOString(),
    ...extra,
  }
  await db.query(
    `insert into notification (id, "to", channel, template, data, trigger_type, idempotency_key, status, created_at, updated_at)
     values ($1, '', 'feed', 'admin-ui', $2, 'commission-inquiry', $3, 'success', now(), now())`,
    [id, JSON.stringify({ title: "Nová poptávka", description: "x", inquiry }), `mn:inquiry:${prefix}`],
  )
  return { n: id }
}
const INQ_SCRUB = [/#[0-9]+/g, /\b\d{10}\b/g, /em_mock_\d+/g, /Kdy: [^\n]*/g, /-[0-9a-f]{8}\.pdf/g, /X-Amz-(Date|Signature)=[^&"]*/g, /token=[0-9a-f]{32}/g, /[0-9a-f]{64}/g, /MOCK-\d{4}-[0-9A-Z]{4}/g, /\d{1,2}\. \d{1,2}\. \d{4}( v)? \d{1,2}:\d{2}/g, /(zakazky|objednavka)-\d+/g, /dilna-[0-9a-f]{16}/g]
const inquiryCommon = {
  area: "poptavka",
  scrub: INQ_SCRUB,
  ignoreKeys: ["display_id", "order_display_id", "received_at"],
  ignoreCalls: [/^\/api\/internal\/pdf\/render/],
  settle: 9000,
}
const createOrder = (api, fx, body) => api("POST", `/admin/commission-inquiries/${fx.n}/create-order`, body)
featStoreScenarios.push(
  {
    ...inquiryCommon,
    name: "poptávka → objednávka: osobní odběr, cena 0 (bez e-mailu s cenou); podruhé 422",
    fixture: inquiryFixture(),
    action: async ({ api, fx }) => [
      await createOrder(api, fx, { title: "Mísa na míru", brief: "Velká mísa s kopretinami, 30 cm", price: 0, delivery: "pickup" }),
      await createOrder(api, fx, { title: "Mísa na míru", brief: "Znovu", price: 0, delivery: "pickup" }),
    ],
  },
  {
    ...inquiryCommon,
    name: "poptávka → objednávka: Česká pošta, cena s odkazem k platbě (záloha 40 %, poštovné z ceníku, balné), účet zákazníka",
    fixture: async (a) => {
      const c = await customer(a.prefix)
      return { ...(await inquiryFixture({ email: c.email })(a)), customer: c }
    },
    action: async ({ api, fx }) => [
      await createOrder(api, fx, {
        name: "  Jana   Marie Nová ",
        phone: null,
        title: "Talíře na míru",
        brief: "Šest talířů s monogramem",
        price: "3600",
        deposit_percentage: 40,
        quantity: 6,
        delivery: "post",
        address: { address_1: " Lipová 12 ", city: "Písek", postal_code: "39701", company: "Keramika s.r.o." },
        parcel_size: "velke",
        packaging_total: 45,
        photo_urls: ["https://img.example.test/b.jpg", "https://cizi.example.test/x.jpg"],
      }),
    ],
  },
  {
    ...inquiryCommon,
    name: "poptávka → objednávka: cena bez odeslání (poznámka pro dílnu), ruční poštovné",
    fixture: inquiryFixture({ phone: null, photo_urls: [] }),
    action: async ({ api, fx, prefix }) => [
      await createOrder(api, fx, { email: `Jiny.${prefix}@Poptavka.Test`, title: "Váza", brief: "Vysoká váza", price: 1234.5, send_payment_link: false, delivery: "post", fragile: false, shipping_total: 149, address: { address_1: "Nádražní 5", address_2: "byt 3", city: "Tábor", postal_code: "390 02" } }),
    ],
  },
  {
    ...inquiryCommon,
    name: "poptávka → objednávka: chyby formuláře, neexistující poptávka",
    // Víc chyb 400 nad novým klíčem alarmu dne: souběžné zvonky Medusy náhodně ztratí řádek
    // fronty `alarm:ve-fronte` (README „awcfix“) — chyba předem přes Medusu (jako `warmAlarm`).
    fixture: async (a) => {
      const fx = await inquiryFixture()(a)
      const r = await a.api("POST", `/admin/commission-inquiries/${fx.n}/create-order`, {})
      if (r.status !== 400) throw new Error(`zahřátí alarmu: čekal 400, vrátil ${r.status}`)
      return fx
    },
    ignoreTables: ERR,
    action: async ({ api, fx }) => {
      const base = { title: "Mísa", brief: "Zadání", price: 100, delivery: "pickup" }
      const out = []
      for (const body of [
        {},
        { ...base, title: "  " },
        { ...base, price: "abc" },
        { ...base, price: -5 },
        { ...base, price: 2000000 },
        { ...base, delivery: "drone" },
        { ...base, delivery: "post" },
        { ...base, delivery: "post", address: { address_1: "Lipová 1", city: "Písek", postal_code: "3970" } },
        { ...base, quantity: 2.5 },
        { ...base, quantity: 0 },
        { ...base, deposit_percentage: 70 },
        { ...base, email: "spatny" },
        { ...base, title: 5 },
        { ...base, parcel_size: "obri" },
        { ...base, shipping_total: -1 },
        { ...base, photo_urls: ["nejde"] },
        { ...base, name: "" },
      ])
        out.push(await createOrder(api, fx, body))
      out.push(await api("POST", "/admin/commission-inquiries/noti_neni/create-order", base))
      return out
    },
  },
)

// ── poptávka ze stránky Výroba (Store API) ─────────────────────────────────────
const PK = async () => {
  const lib = await import("./orders-fixtures.mjs")
  return lib.publishableKey(await lib.adminToken())
}
let pkCache
/** Store API s vlastní IP v `X-Forwarded-For` (omezovač podle IP; Medusa má `trust proxy = 1`). */
async function storeInquiry(base, body, ip) {
  pkCache ??= await PK()
  const r = await fetch(`${base}/store/commission-inquiries`, {
    method: "POST",
    headers: { "x-publishable-api-key": pkCache, "content-type": "application/json", "x-forwarded-for": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
  const text = await r.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: r.status, body: json, engine: r.headers.get("x-engine") }
}
const ipOf = (prefix) => `10.${prefix.charCodeAt(3) % 200}.${parseInt(prefix.slice(-3), 36) % 250}.${(prefix.length * 7) % 250}`
const inquiryBody = (prefix, extra = {}) => ({
  description: "Velká mísa s kopretinami, viz https://example.test/inspirace",
  dimensions: "30 cm",
  name: "Jana Poptávková",
  email: `${prefix}@vyroba.test`,
  phone: "777 123 456",
  terms_accepted: true,
  terms_version: "2026-01-01",
  ...extra,
})
featStoreScenarios.push(
  {
    area: "poptavka-obchod",
    name: "poptávka z obchodu: chyby schématu a fotek, honeypot",
    action: async ({ base, prefix }) => {
      const ip = ipOf(prefix)
      const out = []
      for (const body of [
        {},
        [],
        inquiryBody(prefix, { description: " " }),
        inquiryBody(prefix, { email: "spatny" }),
        inquiryBody(prefix, { terms_accepted: "ano" }),
        inquiryBody(prefix, { phone: "12" }),
        inquiryBody(prefix, { terms_version: "v1" }),
        inquiryBody(prefix, { dimensions: "x".repeat(301) }),
        inquiryBody(prefix, { photos: Array.from({ length: 7 }, () => ({ filename: "a.jpg", mime_type: "image/jpeg", data: "/9j/" })) }),
        inquiryBody(prefix, { photos: [{ filename: "a.gif", mime_type: "image/gif", data: "R0lGOD" }] }),
        inquiryBody(prefix, { photos: [{ filename: "a.jpg", mime_type: "image/jpeg", data: "aGVsbG8=" }] }),
        inquiryBody(prefix, { photos: [{ filename: "a.jpg", mime_type: "image/jpeg", data: "====" }] }),
        inquiryBody(prefix, { photos: [{ filename: "", mime_type: "image/jpeg", data: "x" }] }),
        inquiryBody(prefix, { country_code: 5 }),
        inquiryBody(prefix, { website: "http://spam.test" }),
      ])
        out.push(await storeInquiry(base, body, ip), await pause())
      return out.filter(Boolean)
    },
  },
  {
    area: "poptavka-obchod",
    name: "poptávka z obchodu: s fotkami (soukromé úložiště), k výrobku, anglicky; bez fotek a znovu totéž",
    action: async ({ base, prefix }) => {
      const ip = ipOf(prefix)
      return [
        await storeInquiry(base, inquiryBody(prefix, {
          motif: "Kopretiny",
          deadline: "do Vánoc",
          product_handle: "misa",
          product_title: "Mísa",
          country_code: "DE",
          photos: [
            { filename: "Zahrada č. 1.JPG", mime_type: "image/jpeg", data: `data:image/jpeg;base64,${JPG.toString("base64")}` },
            { filename: "plan.png", mime_type: " IMAGE/PNG ", data: PNG.toString("base64") },
          ],
        }), ip),
        await storeInquiry(base, inquiryBody(`${prefix}b`, { phone: "" }), ip),
        await storeInquiry(base, inquiryBody(`${prefix}b`, { phone: "" }), ip),
      ]
    },
    scrub: [/[0-9a-f]{40}/g, /poptavka-[a-z0-9-]+-[0-9A-HJKMNP-TV-Z]{26}\.(jpg|png)/g, /\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, /\d{1,2}\. \d{1,2}\. \d{4} \d{2}:\d{2}(:\d{2})?/g, /\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/g],
  },
)

// ── neplatné tvary těla (bez přeposlání Meduse) ────────────────────────────────
featStoreScenarios.push({
  area: "zakazky-doprava",
  name: "akce zakázky a stav poptávky: pole místo objektu, neznámá akce / stav",
  fixture: inquiryFixture(),
  // Mezery mezi chybami: souběžné alarmy hlídky o týž klíč Medusa slučuje náhodně.
  action: async ({ api, fx }) => [
    await api("POST", ACT, []),
    await pause(),
    await api("POST", ACT, { action: "neznama" }),
    await pause(),
    await api("POST", ACT, { action: 5 }),
    await api("POST", `/admin/commission-inquiries/${fx.n}/status`, []),
    await pause(),
    await api("POST", `/admin/commission-inquiries/${fx.n}/status`, { status: "smazano" }),
    await api("POST", `/admin/commission-inquiries/${fx.n}/create-order`, []),
    await api("POST", "/admin/shipping-labels/blank", []),
  ].filter(Boolean),
  ignoreTables: ERR,
  scrub: [KDY],
})
