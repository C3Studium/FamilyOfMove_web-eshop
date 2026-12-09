// Scénáře admin dílu 6 pro `admin-write-check.mjs` (poslední zápisy adminu: zakázky — výroba
// a doplatky, poukazy s ComGate, kurzy, sezónní výběry, akce s pravidly, ceníky, sady,
// texty e-mailů, doprava do zahraničí, iDoklad, operations, Zákazníci+, hromadná fáze).
// Tvar jako `admin-write-scenarios.mjs`.
import { publishedProduct } from "./admin-write-scenarios-5.mjs"

const MOCK = process.argv.find((a) => a.startsWith("--mock="))?.split("=").slice(1).join("=") ?? "http://127.0.0.1:9317"

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

/** Pevné odpovědi mocku (`[{route, status, body}]`) — platí, dokud je někdo nezmění. */
export const mockReplies = (list) => fetch(`${MOCK}/__mock/replies`, { method: "POST", body: JSON.stringify(list) })

const dropProducts = async ({ api, prefix }) => {
  const r = await api("GET", `/admin/products?q=${prefix}&fields=id`)
  for (const p of r.body?.products ?? []) await api("DELETE", `/admin/products/${p.id}`)
}

// Alarm z chyby Medusa podruhé neposílá (sloučení) — u chybových scénářů se zvonek nesrovnává.
const ERR = ["notification"]
const KDY = [/Kdy: [^\n]*/g]

/**
 * Alarm provozní hlídky (`posliAlarm`, bez čekání) = zvonek s klíčem `mn:hlidka…-<podpis>:<den>`
 * + řádek fronty `alarm:ve-fronte`. Víc stejných chyb v jedné akci (stejná cesta a stav = stejný
 * podpis): když klíč dne ještě neexistuje, souběžné zvonky se předbíhají, druhý narazí na
 * jedinečný `idempotency_key`, `posliAlarm` chybu spolkne a jeho řádek fronty chybí — podle
 * rychlosti (změřeno: Medusa nad novým klíčem jednou 2, jindy 3 řádky ze 3 chyb). Žádné
 * slučování to není a Rust má tutéž logiku (`provoz::hlidka`), jen ve srovnání nový klíč potká
 * vždy A a B už ho najde. Přípravek proto tutéž chybu jednou pošle Meduse předem: klíč dne
 * existuje a obě strany zařadí do fronty každou chybu (srovná se i počet).
 */
export const warmAlarm = async (api, method, path, body) => {
  const r = await api(method, path, body)
  if (r.status < 400) throw new Error(`zahřátí alarmu: ${path} čekal chybu, vrátil ${r.status}`)
}

export const scenarios6 = [
  // ── pořadí provedení v seznamech (integrátor: 9 rozdílů po sloučení admin5) ──
  {
    area: "poradi",
    name: "pořadí provedení: úprava provedení, pak Produkty+ a operations/products",
    fixture: async (a) => ({ product: await publishedProduct(a) }),
    // Nová verze řádku (UPDATE) leží fyzicky za druhým provedením, index ji vede pod
    // původním místem — pořadí v odpovědi určuje plán dotazu Medusy. Na malé kopii DB volí
    // Postgres sekvenční čtení (pořadí = `ctid`); plán s indexem (jako na hlavní DB) jde
    // vynutit `alter database <kopie> set enable_seqscan = off` + nové spojení obou stran —
    // tak naměřeno 6. 12.: staré `order by ctid` DIFF (variants[0]), dotaz stejného tvaru OK.
    action: async ({ api, fx, prefix, db }) => {
      const first = fx.product.variants.find((v) => v.title === "Malá")
      await db.query("update product_variant set title = title where id = $1", [first.id])
      return [
        await api("GET", `/admin/workbench/products?q=${prefix}`),
        await api("GET", `/admin/operations/products?kind=standard&q=${prefix}&limit=5000`),
      ]
    },
    cleanup: dropProducts,
  },

  // ── texty e-mailů ──────────────────────────────────────────────────────────
  // Katalog šablon dává služba obchodu (mock); Medusa i Rust si ho drží minutu v paměti —
  // proto nejdřív scénář bez služby (503), pak s ní.
  {
    area: "emaily",
    name: "texty e-mailů: služba obchodu neodpovídá → 503",
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api }) => {
      await mockReplies([])
      return [await api("GET", "/admin/email-texty"), await api("POST", "/admin/email-texty", { template: "welcome", values: {} })]
    },
  },
  {
    area: "emaily",
    name: "texty e-mailů: seznam, uložit, vrátit výchozí, neznámá šablona",
    fixture: async ({ api }) => {
      await warmAlarm(api, "POST", "/admin/email-texty", { values: {} })
      // V čerstvé kopii DB je `store.metadata` null a první uložení zapíše celé `merchant_settings`
      // (výchozí hodnoty) — jen u strany, která běží první (Rust z null zapíše totéž, ověřeno).
      // Přípravek nastavení založí předem: obě strany začínají ze stejného stavu.
      await mockReplies([{ route: "GET /api/internal/email/templates", status: 200, body: { templates: EMAIL_CATALOG } }])
      ok(await api("POST", "/admin/email-texty", { template: "order-placed", values: {} }), "nastavení")
      await mockReplies([])
      return {}
    },
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api, prefix, mock }) => {
      await mockReplies([{ route: "GET /api/internal/email/templates", status: 200, body: { templates: EMAIL_CATALOG } }])
      // Přípravek (přes Medusu) nahřeje katalog šablon jen v paměti Medusy — strana B by ho pak
      // jako jediná načítala znovu. Nahřát i stranu pod testem a volání mocku smazat.
      await api("GET", "/admin/email-texty")
      await fetch(`${mock}/__mock/reset`, { method: "POST" })
      const out = [
        await api("GET", "/admin/email-texty"),
        await api("POST", "/admin/email-texty", { template: "order-placed", values: { subject: `${prefix} předmět`, title: "   ", intro: "Ahoj", bogus: "x", body: 5 } }),
        await api("POST", "/admin/email-texty", { template: "welcome", values: ["a"] }),
        await api("POST", "/admin/email-texty", { template: "order-placed", values: {} }),
        await api("POST", "/admin/email-texty", { template: "merchant-notification#odber", values: {} }),
        await api("POST", "/admin/email-texty", { values: {} }),
      ]
      await mockReplies([])
      return out
    },
  },
]

// ── doprava do zahraničí ─────────────────────────────────────────────────────
const CNB_ROUTE = "GET /ext/www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt"
const CNB_TEXT = "05.12.2026 #236\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|24,315\nMaďarsko|forint|100|HUF|6,127\nPolsko|zlotý|1|PLN|5,712\n"
const cnbOk = () => mockReplies([{ route: CNB_ROUTE, status: 200, body: CNB_TEXT }])
/** Volba „do zahraničí“ (zóna, typ, pravidla, geo zóny) a klíče nastavení pryč — každá strana začíná bez ní. */
const dropInternational = async ({ db }) => {
  await mockReplies([])
  const so = await db.query("select id, service_zone_id, shipping_option_type_id from shipping_option where data->>'international' = 'true'")
  for (const o of so.rows) {
    await db.query("delete from shipping_option_rule where shipping_option_id = $1", [o.id])
    await db.query("delete from shipping_option where id = $1", [o.id])
    await db.query("delete from shipping_option_type where id = $1", [o.shipping_option_type_id])
  }
  const z = await db.query("select id from service_zone where name = 'Zahraničí'")
  for (const r of z.rows) {
    await db.query("delete from geo_zone where service_zone_id = $1", [r.id])
    await db.query("delete from service_zone where id = $1", [r.id])
  }
  await db.query(
    "update store set metadata = jsonb_set(metadata, '{merchant_settings}', (metadata->'merchant_settings') - 'international_cp_services' - 'international_parcel_weight_kg' - 'international_packaging_kg') where metadata ? 'merchant_settings'"
  )
}
const INTL_BODY = {
  countries: ["sk", "SK ", "gb", "xx", "cz"],
  overrides_czk: { sk: "250,4", de: 100, cz: 50, " pl ": "0" },
  services: ["EMS do zahraničí", "Standardní balík do zahraničí - prioritní", "nic"],
  parcel_weight_kg: "2,5",
  packaging_kg: 0.34,
}

export const scenariosIntl = [
  {
    area: "zahranici",
    name: "doprava do zahraničí: čtení, náhled, kalkulačka, ceník (bez volby)",
    fixture: async (a) => (await dropInternational(a), {}),
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api }) => {
      await cnbOk()
      const out = []
      for (const p of ["", "?kg=2,5", "?kg=5&sluzby=EMS%20do%20zahrani%C4%8D%C3%AD|Obchodn%C3%AD%20bal%C3%ADk%20do%20zahrani%C4%8D%C3%AD", "?kg=40&sluzby=nic", "?zeme=sk&kg=2.5", "?zeme=DE&kg=0,5", "?zeme=us&kg=30", "?zeme=de&kg=31", "?zeme=x1&kg=1", "?zeme=de"])
        out.push(await api("GET", `/admin/international-shipping${p}`))
      out.push(await api("GET", "/admin/international-shipping/cenik"))
      await mockReplies([])
      // Bez kurzu ČNB (mock 404) — tabulka jen v korunách.
      out.push(await api("GET", "/admin/international-shipping"))
      return out
    },
  },
  {
    area: "zahranici",
    name: "doprava do zahraničí: první uložení založí zónu, volbu a geo zóny",
    fixture: async (a) => (await dropInternational(a), {}),
    action: async ({ api }) => {
      await cnbOk()
      const out = [await api("POST", "/admin/international-shipping", INTL_BODY), await api("GET", "/admin/international-shipping?kg=1")]
      await mockReplies([])
      return out
    },
    cleanup: dropInternational,
  },
  {
    area: "zahranici",
    name: "doprava do zahraničí: další uložení (země pryč, služby všechny) + chyby",
    fixture: async (a) => {
      await dropInternational(a)
      await cnbOk()
      ok(await a.api("POST", "/admin/international-shipping", INTL_BODY), "první uložení")
      await mockReplies([])
      await warmAlarm(a.api, "POST", "/admin/international-shipping", { parcel_weight_kg: "31" })
      return {}
    },
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api }) => [
      await api("POST", "/admin/international-shipping", { countries: [], parcel_weight_kg: 3, packaging_kg: "" }),
      await api("POST", "/admin/international-shipping", { services: [], parcel_weight_kg: 3 }),
      await api("POST", "/admin/international-shipping", { parcel_weight_kg: "31" }),
      await api("POST", "/admin/international-shipping", { parcel_weight_kg: 2, packaging_kg: -1 }),
      await api("POST", "/admin/international-shipping", { parcel_weight_kg: 2, packaging_kg: "abc", countries: ["gb"], overrides_czk: { gb: 900 } }),
    ],
    cleanup: dropInternational,
  },
  {
    area: "zahranici",
    name: "doprava do zahraničí: kurz ČNB nejde stáhnout → 500 (nastavení už uložené)",
    fixture: async (a) => (await dropInternational(a), {}),
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api }) => {
      await mockReplies([])
      return api("POST", "/admin/international-shipping", { countries: ["sk"], parcel_weight_kg: 4 })
    },
    cleanup: dropInternational,
  },
  {
    area: "zahranici",
    name: "doprava do zahraničí: zkušební e-mail o chybě ceníku",
    scrub: [/\d+\. \d+\. \d{4} \d+:\d\d:\d\d/g, /cp-cenik-chyba-zkouska:\d+/g, /^\d{13}$/g],
    action: ({ api }) => api("POST", "/admin/international-shipping/cenik/zkusebni-email"),
  },
]
scenarios6.push(...scenariosIntl)

// ── akce: pravidla s popisky (čtení) ─────────────────────────────────────────
const firstId = async (db, sql) => (await db.query(sql)).rows[0]?.id ?? null
const promoFixture = async ({ api, prefix, db }) => {
  const region = await firstId(db, "select id from region where deleted_at is null order by id limit 1")
  const cat = await firstId(db, "select id from product_category where deleted_at is null order by id limit 1")
  const prod = await firstId(db, "select id from product where deleted_at is null order by id limit 1")
  const sc = await firstId(db, "select id from sales_channel where deleted_at is null order by id limit 1")
  const sot = await firstId(db, "select id from shipping_option_type where deleted_at is null order by id limit 1")
  const mk = async (body) => ok(await api("POST", "/admin/promotions", body), "akce").promotion
  const std = await mk({
    code: `${prefix}A`, type: "standard", status: "draft", is_automatic: false,
    application_method: { type: "percentage", target_type: "items", allocation: "each", value: 10, max_quantity: 3,
      target_rules: [{ attribute: "items.product.id", operator: "in", values: [prod, "prod_neni"] }, { attribute: "items.product.categories.id", operator: "eq", values: [cat] }] },
    rules: [{ attribute: "region.id", operator: "in", values: [region] }, { attribute: "shipping_address.country_code", operator: "in", values: ["cz", "sk"] }, { attribute: "sales_channel_id", operator: "ne", values: [sc] }, { attribute: "email", operator: "eq", values: ["x@y.cz"] }],
  })
  const fixed = await mk({ code: `${prefix}B`, type: "standard", status: "draft", application_method: { type: "fixed", target_type: "order", value: 100, currency_code: "czk" } })
  const ship = await mk({ code: `${prefix}D`, type: "standard", status: "draft", application_method: { type: "percentage", target_type: "shipping_methods", allocation: "across", value: 100, target_rules: [{ attribute: "shipping_methods.shipping_option.shipping_option_type_id", operator: "in", values: [sot] }] } })
  const buyget = await mk({
    code: `${prefix}C`, type: "buyget", status: "draft",
    application_method: { type: "percentage", target_type: "items", allocation: "each", value: 100, max_quantity: 1, apply_to_quantity: 1, buy_rules_min_quantity: 2,
      buy_rules: [{ attribute: "items.product.id", operator: "in", values: [prod] }], target_rules: [{ attribute: "items.product.id", operator: "in", values: [prod] }] },
  })
  return { promos: [std, fixed, ship, buyget] }
}
const dropPromos = async ({ api, prefix }) => {
  const r = await api("GET", `/admin/promotions?q=${prefix}&fields=id&limit=50`)
  for (const p of r.body?.promotions ?? []) await api("DELETE", `/admin/promotions/${p.id}`)
}
scenarios6.push({
  area: "akce",
  name: "akce: pravidla, cílení a kup-dostaneš s popisky (rules / target-rules / buy-rules)",
  fixture: promoFixture,
  // Hodnoty pravidla se čtou bez ORDER BY (Medusa i Rust fyzické pořadí, ověřeno) — v celém běhu
  // je přípravek každé strany jinde v tabulce (volné místo po smazaných řádcích); srovná se obsah.
  sortArrays: ["values"],
  ignoreTables: ERR,
  scrub: KDY,
  action: async ({ api, fx }) => {
    const out = []
    for (const p of fx.promos) for (const t of ["rules", "target-rules", "buy-rules"]) out.push(await api("GET", `/admin/promotions/${p.id}/${t}`))
    out.push(await api("GET", "/admin/promotions/promo_nope/rules?promotion_type=standard&application_method_type=fixed"))
    out.push(await api("GET", "/admin/promotions/promo_nope/target-rules?application_method_target_type=shipping_methods&promotion_type=buyget"))
    out.push(await api("GET", `/admin/promotions/${fx.promos[0].id}/nic`))
    return out
  },
  cleanup: dropPromos,
})

const EMAIL_CATALOG = [
  { id: "order-placed", subject: "Děkujeme za objednávku", fields: { preview: "Shrnutí", title: "Děkujeme", intro: "Úvod", body: "Text", extra: "Navíc" } },
  { id: "welcome", subject: "Vítejte v obchodě", fields: { title: "Vítejte", cta: "Nakupovat", n: 3 } },
  { id: "course-reminder", subject: "Připomínka kurzu", fields: {} },
  { id: "merchant-daily-summary", subject: "Souhrn", fields: { title: "Včera" } },
]

// ── kolekce, sezónní výběry, položky objednávky (čtení a zápisy) ─────────────
const dropSelections = async ({ db, prefix }) => {
  const r = await db.query("select id from seasonal_selection where handle like $1", [`${prefix.toLowerCase()}%`])
  for (const s of r.rows) {
    await db.query("delete from seasonal_selection_item where selection_id = $1", [s.id])
    await db.query("delete from seasonal_selection where id = $1", [s.id])
  }
}
// Pořadí položek výběru Medusa neurčuje (detail i po založení jednou podle `display_order`,
// jindy v pořadí vložení) — srovnávají se seřazené podle obsahu.
const sortItems = (res) => {
  for (const r of Array.isArray(res) ? res : [res]) {
    const b = r.body ?? {}
    for (const s of [b.seasonal_selection, ...(b.seasonal_selections ?? [])]) {
      if (Array.isArray(s?.items)) s.items.sort((x, y) => `${x.display_order}|${x.product_id}`.localeCompare(`${y.display_order}|${y.product_id}`))
    }
  }
  return res
}
const selFixture = async ({ api, prefix, db }) => {
  const prods = (await db.query("select id from product where deleted_at is null order by id limit 3")).rows.map((r) => r.id)
  const pl = (await db.query("select id from price_list where deleted_at is null order by id limit 1")).rows[0]?.id ?? null
  const s = ok(await api("POST", "/admin/merchant-catalog/seasonal-selections", { title: `${prefix} Vánoce`, handle: `${prefix.toLowerCase()}-vanoce`, items: [{ product_id: prods[0], display_order: 5 }, { product_id: prods[1] }] }), "výběr").seasonal_selection
  return { selection: s, prods, pl }
}
scenarios6.push(
  {
    area: "katalog",
    name: "kolekce a položky objednávky (čtení)",
    action: async ({ api, db }) => {
      const out = []
      for (const p of ["", "?limit=2&offset=1", "?q=a", "?q=a%20o&limit=3", "?q="]) out.push(await api("GET", `/admin/merchant-catalog/collections${p}`))
      const c = (await db.query("select id from product_collection where deleted_at is null order by id limit 2")).rows
      for (const x of c) out.push(await api("GET", `/admin/merchant-catalog/collections/${x.id}`))
      out.push(await api("GET", "/admin/merchant-catalog/collections/pcol_nope"))
      const multi = (await db.query("select order_id, item_id from order_item group by 1, 2 having count(*) > 1 order by 1 limit 3")).rows
      for (const m of multi) {
        out.push(await api("GET", `/admin/orders/${m.order_id}/line-items?fields=%2Bquantity&item_id=${m.item_id}`))
        out.push(await api("GET", `/admin/orders/${m.order_id}/line-items?item_id%5B0%5D=${m.item_id}&version=1`))
        out.push(await api("GET", `/admin/orders/${m.order_id}/line-items`))
      }
      out.push(await api("GET", "/admin/orders/order_nope/line-items"))
      return out
    },
  },
  {
    area: "katalog",
    name: "kolekce: neplatný limit (→ Medusa, hláška validátoru)",
    errorAlarms: true,
    cut: true,
    action: async ({ api }) => [await api("GET", "/admin/merchant-catalog/collections?limit=0"), await api("GET", "/admin/merchant-catalog/collections?limit=abc")],
  },
  {
    area: "vybery",
    name: "sezónní výběr: založit (+ chyby), číst",
    fixture: async ({ api, prefix }) => {
      const h = prefix.toLowerCase()
      await warmAlarm(api, "POST", "/admin/merchant-catalog/seasonal-selections", { title: `${prefix} Zima`, handle: `${h}-zima`, starts_at: "2026-09-01T00:00:00Z", ends_at: "2026-06-01T00:00:00Z" })
      return {}
    },
    action: async ({ api, prefix, db }) => {
      const prods = (await db.query("select id from product where deleted_at is null order by id limit 3")).rows.map((r) => r.id)
      const h = prefix.toLowerCase()
      return sortItems([
        await api("POST", "/admin/merchant-catalog/seasonal-selections", { title: `${prefix} Léto`, handle: `${h}-leto`, description: "Letní", publication_status: "published", starts_at: "2026-06-01T00:00:00.000Z", ends_at: "2026-09-01T00:00:00Z", on_end: "hide_products", items: [{ product_id: prods[2], display_order: 3 }, { product_id: prods[0], display_order: 1 }, { product_id: prods[1] }] }),
        await api("POST", "/admin/merchant-catalog/seasonal-selections", { title: `${prefix} Zima`, handle: `${h}-zima`, starts_at: "2026-09-01T00:00:00Z", ends_at: "2026-06-01T00:00:00Z" }),
        await api("POST", "/admin/merchant-catalog/seasonal-selections", { title: `${prefix} Nic`, handle: `${h}-nic`, items: [{ product_id: "prod_neni" }] }),
        await api("POST", "/admin/merchant-catalog/seasonal-selections", { title: `${prefix} Ceník`, handle: `${h}-cenik`, linked_price_list_id: "plist_neni" }),
        await api("GET", "/admin/merchant-catalog/seasonal-selections?limit=100"),
        await api("GET", "/admin/merchant-catalog/seasonal-selections?publication_status=published&limit=100"),
      ])
    },
    ignoreTables: ERR,
    scrub: KDY,
    cleanup: dropSelections,
  },
  {
    area: "vybery",
    name: "sezónní výběr: upravit (položky, ceník, stav), detail, smazat",
    fixture: selFixture,
    ignoreTables: ERR,
    // Položky založené a hned zase smazané v téže akci nemají v rozdílu DB zástupce.
    scrub: [...KDY, /^[0-9A-HJKMNP-TV-Z]{26}$/g],
    action: async ({ api, fx }) => {
      const id = fx.selection.id
      return sortItems([
        await api("PATCH", `/admin/merchant-catalog/seasonal-selections/${id}`, { publication_status: "archived", on_end: "hide_products", ...(fx.pl ? { linked_price_list_id: fx.pl } : {}), items: [{ product_id: fx.prods[2] }, { product_id: fx.prods[0], display_order: 0 }] }),
        await api("GET", `/admin/merchant-catalog/seasonal-selections/${id}`),
        await api("PATCH", `/admin/merchant-catalog/seasonal-selections/${id}`, { description: null, ends_at: null }),
        await api("PATCH", `/admin/merchant-catalog/seasonal-selections/${id}`, { items: [] }),
        await api("DELETE", `/admin/merchant-catalog/seasonal-selections/${id}`),
        await api("GET", `/admin/merchant-catalog/seasonal-selections/${id}`),
      ])
    },
    cleanup: dropSelections,
  },
)

// ── Objednávky+: hromadná fáze ───────────────────────────────────────────────
let ordersLib6
const V1_6 = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"
const CP_ADDRESS6 = { shipping: "so_01M915GZ8672EBHA5Y5CPZ6EE8", provider: "pp_dobirka_ceska-posta" }
export async function placeOrder6(prefix, { shipping, provider } = CP_ADDRESS6, tag = "") {
  process.env.MEDUSA_URL ??= "http://localhost:9316"
  ordersLib6 ??= await import("./orders-fixtures.mjs")
  const admin = await ordersLib6.adminToken()
  const store = ordersLib6.client(await ordersLib6.publishableKey(admin))
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  return ordersLib6.placeOrder(store, { email: `${prefix}${tag}@objednavka.test`, region, lines: [{ variant_id: V1_6, quantity: 1 }], shipping, provider })
}
scenarios6.push(
  {
    area: "davka",
    name: "hromadná fáze: dvě objednávky (Připravujeme), zamítnutý přechod, vše zamítnuto → 422",
    fixture: async ({ prefix }) => ({ o1: await placeOrder6(prefix, CP_ADDRESS6, "a"), o2: await placeOrder6(prefix, CP_ADDRESS6, "b") }),
    fixtureSettle: 6000,
    // Číslo objednávky (ne zástupce `<F:order#1>`) — jinak by se nedalo poznat, které objednávce e-mail patří.
    scrub: [/(?<![a-z_])#[0-9]+/g, ...KDY],
    ignoreKeys: ["display_id"],
    ignoreTables: ERR,
    action: async ({ api, fx }) => [
      await api("POST", "/admin/workbench/orders/batch-stage", { order_ids: [fx.o1, fx.o2], stage: "working" }),
      await api("POST", "/admin/workbench/orders/batch-stage", { order_ids: [fx.o1, fx.o2], stage: "shipping", note: "Zabaleno" }),
      await api("POST", "/admin/workbench/orders/batch-stage", { order_ids: [fx.o1], stage: "received" }),
      await api("POST", "/admin/workbench/orders/batch-stage", { order_ids: [fx.o2, fx.o1], stage: "payment_problem", note: "" }),
    ],
  },
  {
    area: "davka",
    name: "hromadná fáze: neplatné tělo a neexistující objednávka → Medusa",
    errorAlarms: true,
    cut: true,
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api }) => [
      await api("POST", "/admin/workbench/orders/batch-stage", { order_ids: [], stage: "working" }),
      await api("POST", "/admin/workbench/orders/batch-stage", { order_ids: ["order_x"], stage: "nic" }),
    ],
  },
)

// ── Zákazníci+: slevový kód z karty ──────────────────────────────────────────
const loyaltyFixture = (state) => async ({ api, prefix, db }) => {
  const email = `${prefix}@zakaznik.test`
  const c = ok(await api("POST", "/admin/customers", { email, first_name: "Jana", last_name: prefix }), "zákazník").customer
  if (state) {
    await db.query(
      "insert into newsletter_subscriber (id, email, source, subscribed_at, confirmed_at, unsubscribed_at) values ($1, $2, 'test', now(), $3, $4)",
      [`nlsub_${prefix}`, email, state === "pending" ? null : new Date(), state === "unsubscribed" ? new Date() : null],
    )
  }
  return { customer: c.id }
}
// Kód je náhodný (u každé strany jiný) — v odpovědi, kampani, e-mailu i deníku.
// Token odhlášení = HMAC e-mailu (předpona strany). Jeden kód na scénář — náhodné kódy by
// jinak zamíchaly pořadí zástupců nových řádků.
const CODE_SCRUB = [/DIKY-[A-Z0-9]{6}/g, /em_mock_\d+/g, /token=[0-9a-f]{32}/g]
const dropLoyalty = async ({ db, prefix }) => {
  await db.query("delete from newsletter_subscriber where email like $1", [`${prefix}%`])
}
scenarios6.push(
  {
    area: "vernost",
    name: "slevový kód: odeslat (výchozí sleva)",
    fixture: loyaltyFixture("confirmed"),
    scrub: CODE_SCRUB,
    ignoreKeys: ["expires_at", "expiresAt", "starts_at", "ends_at"],
    action: ({ api, fx }) => api("POST", `/admin/workbench/customers/${fx.customer}/loyalty-code`, {}),
    cleanup: dropLoyalty,
  },
  {
    area: "vernost",
    name: "slevový kód: poděkovat (vlastní sleva a platnost)",
    fixture: loyaltyFixture("confirmed"),
    scrub: CODE_SCRUB,
    ignoreKeys: ["expires_at", "expiresAt", "starts_at", "ends_at"],
    action: ({ api, fx }) => api("POST", `/admin/workbench/customers/${fx.customer}/thank-you`, { percentage: 25, valid_days: 7 }),
    cleanup: dropLoyalty,
  },
  {
    area: "vernost",
    name: "slevový kód: neplatné tělo, náhled bez služby obchodu",
    fixture: loyaltyFixture("confirmed"),
    scrub: [...CODE_SCRUB, ...KDY],
    ignoreTables: ERR,
    action: async ({ api, fx }) => [
      await api("POST", `/admin/workbench/customers/${fx.customer}/loyalty-code`, { percentage: 51 }),
      await api("POST", `/admin/workbench/customers/${fx.customer}/loyalty-code/preview`, { valid_days: 1.5 }),
    ],
    cleanup: dropLoyalty,
  },
  {
    area: "vernost",
    name: "slevový kód: neodebírá / nepotvrdil / odhlásil / neznámý zákazník",
    fixture: async (a) => ({ none: (await loyaltyFixture(null)({ ...a, prefix: `${a.prefix}n` })).customer, pending: (await loyaltyFixture("pending")({ ...a, prefix: `${a.prefix}p` })).customer, unsub: (await loyaltyFixture("unsubscribed")({ ...a, prefix: `${a.prefix}u` })).customer }),
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api, fx }) => [
      await api("POST", `/admin/workbench/customers/${fx.none}/loyalty-code`, {}),
      await api("POST", `/admin/workbench/customers/${fx.pending}/loyalty-code`, {}),
      await api("POST", `/admin/workbench/customers/${fx.unsub}/thank-you`, {}),
      await api("POST", "/admin/workbench/customers/cus_nope/loyalty-code", {}),
    ],
    cleanup: dropLoyalty,
  },
)

// ── iDoklad: vystavit fakturu, označit uhrazenou ─────────────────────────────
// PDF faktury kreslí iDoklad (mock); čísla a id dokladu dává mock postupně.
// Otisk PDF potvrzení objednávky (číslo a čas objednávky se u stran liší).
const IDOKLAD_SCRUB = [/^[0-9a-f]{64}$/g, /faktura-\d+-[0-9A-Z]{26}/g, /(?<![a-z_])#[0-9]+/g, /em_mock_\d+/g, /-[0-9a-f]{8}\.pdf/g, /X-Amz-(Date|Signature)=[^&"]*/g, /token=[0-9a-f]{32}/g, ...KDY]
scenarios6.push(
  {
    area: "idoklad",
    name: "iDoklad: vystavit fakturu, podruhé ne, označit uhrazenou, podruhé jen stav",
    fixture: async ({ prefix }) => ({ order: await placeOrder6(prefix) }),
    fixtureSettle: 6000,
    scrub: IDOKLAD_SCRUB,
    ignoreKeys: ["display_id", "invoice_id", "invoice_number", "pdf_url", "issued_at", "paid_at"],
    ignoreTables: ERR,
    action: async ({ api, fx }) => [
      await api("POST", `/admin/idoklad/orders/${fx.order}/mark-paid`),
      await api("POST", `/admin/idoklad/orders/${fx.order}/issue`),
      await api("POST", `/admin/idoklad/orders/${fx.order}/issue`),
      await api("POST", `/admin/idoklad/orders/${fx.order}/mark-paid`),
      await api("POST", `/admin/idoklad/orders/${fx.order}/mark-paid`),
      await api("POST", "/admin/idoklad/orders/order_nope/issue"),
    ],
    // Mock iDokladu dává obě stranám doklad 7001 — e-mail `invoice:7001` by druhá strana
    // (správně) neposlala podruhé. Po první straně se jeho záznam smaže.
    cleanup: async ({ db }) => {
      await db.query("delete from notification where idempotency_key like 'invoice:%'")
    },
  },
)

// ── kurzy: žádost o místo (schválit / zamítnout) ────────────────────────────
const requestFixture = async ({ api, prefix, db }) => {
  const t = ok(await api("POST", "/admin/courses/terms", { title: `${prefix} Točení`, location: "Dílna", starts_at: "2027-03-06T09:00:00.000Z", capacity: 1, price_single: 1200, status: "published" }), "termín").term
  const ins = (tag, party, note) =>
    db.query("insert into course_waitlist (id, term_id, name, email, phone, note, party_size, status) values ($1, $2, $3, $4, $5, $6, $7, 'waiting')", [`cwl_${prefix}${tag}`, t.id, `Jana ${tag}`, `${prefix}${tag}@Kurz.test`, "777 111 222", note, party])
  await ins("a", 3, "Přijdeme ve třech")
  await ins("b", 1, null)
  return { term: t, a: `cwl_${prefix}a`, b: `cwl_${prefix}b` }
}
const dropRequests = async ({ db, prefix }) => {
  await db.query("update course_term set deleted_at = now() where title like $1", [`${prefix}%`])
}
scenarios6.push({
  area: "kurzy6",
  name: "kurz: žádost o místo — schválit (rezervace nad kapacitu), zamítnout, podruhé, chyby",
  fixture: requestFixture,
  ignoreTables: ERR,
  scrub: [...KDY, /token=[0-9a-f]{32}/g, /em_mock_\d+/g],
  extraIds: ({ fx }) => ({ REQA: fx.a, REQB: fx.b }),
  action: async ({ api, fx }) => [
    await api("POST", `/admin/courses/reservation-requests/${fx.a}`, { action: "approve", note: "  Vejdete se  " }),
    await api("POST", `/admin/courses/reservation-requests/${fx.b}`, { action: "deny" }),
    await api("POST", `/admin/courses/reservation-requests/${fx.a}`, { action: "deny" }),
    await api("POST", "/admin/courses/reservation-requests/cwl_nope", { action: "approve" }),
    await api("POST", `/admin/courses/reservation-requests/${fx.b}`, { action: "nic" }),
  ],
  cleanup: dropRequests,
})

// ── ceny dopravy (Doprava a platba) ──────────────────────────────────────────
// Přípravek uloží ceny přes Medusu (první uložení dorovná volby — `ensureShippingSetup`),
// akce pak už jen zapisuje ceny do dat voleb.
const RATES = (n) => ({ posta: { small: 90 + n, large: 130 + n, fragile: 60 }, balikovna_adresa: { small: 85 + n, large: 125, fragile: 55 }, balikovna_box: { price: 60 + n }, dopis: { price: 45 } })
scenarios6.push({
  area: "doprava6",
  name: "ceny dopravy: uložit (dorovnané volby), neplatné, vrátit",
  fixture: async ({ api, db }) => {
    ok(await api("POST", "/admin/shipping-rates", RATES(0)), "dorovnání")
    const ids = (await db.query("select id, data->>'id' k from shipping_option where deleted_at is null and data->>'id' in ('balikovna-address', 'cp-letter')")).rows
    return Object.fromEntries(ids.map((r) => [r.k, r.id]))
  },
  // Volby, které dorovnání založilo jen u první strany — stejný zástupce u obou.
  extraIds: ({ fx }) => ({ BA: fx["balikovna-address"], LET: fx["cp-letter"] }),
  ignoreTables: ERR,
  scrub: KDY,
  action: async ({ api }) => [
    await api("POST", "/admin/shipping-rates", RATES(7)),
    await api("GET", "/admin/shipping-rates"),
    await api("POST", "/admin/shipping-rates", { ...RATES(1), dopis: { price: 5001 } }),
    await api("POST", "/admin/shipping-rates", RATES(0)),
  ],
})

// ── zakázky: připomenout doplatek ────────────────────────────────────────────
const MTO_ORDER6 = "order_01M92ZRCRYXMCRSV6S0M9ABHFP"
const CROCK6 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ulid6 = () => Array.from({ length: 26 }, (_, i) => CROCK6[i === 0 ? 0 : Math.floor(Math.random() * 32)]).join("")
/** Kopie zakázky objednávky v dané fázi (+ otevřená žádost o doplatek), původní schovaná. */
const mtoFixture6 = (stage, withRequest) => async ({ db }) => {
  const base = (await db.query("select id from production_order where order_id = $1 order by created_at limit 1", [MTO_ORDER6])).rows[0]
  await db.query("update production_order set deleted_at = now() where id = $1", [base.id])
  const id = ulid6()
  const cols = (await db.query("select column_name from information_schema.columns where table_name = 'production_order' and column_name not in ('id','stage','created_at','updated_at','deleted_at')")).rows.map((r) => `"${r.column_name}"`)
  await db.query(`insert into production_order (id, stage, created_at, updated_at, ${cols.join(",")}) select $1, $2, now(), now(), ${cols.join(",")} from production_order where id = $3`, [id, stage, base.id])
  if (withRequest) {
    await db.query(
      `insert into production_payment_request (id, type, status, amount, raw_amount, currency_code, idempotency_key, production_order_id, payment_url, sent_at)
       values ($1, 'balance', 'sent', 1500, '{"value":"1500","precision":20}', 'czk', $2, $3, 'https://payments.comgate.cz/client/instructions/index?id=TEST-1', now() - interval '2 days')`,
      [ulid6(), `balance:${id}:1500`, id],
    )
    await db.query(
      `insert into production_payment_request (id, type, status, amount, raw_amount, currency_code, idempotency_key, production_order_id, paid_at)
       values ($1, 'deposit', 'paid', 500, '{"value":"500","precision":20}', 'czk', $2, $3, now() - interval '9 days')`,
      [ulid6(), `deposit:${id}`, id],
    )
  }
  return { po: id }
}
const dropPo6 = async ({ db, fx }) => {
  if (fx?.po) await db.query("update production_order set deleted_at = now() where id = $1", [fx.po])
  await db.query("update production_order set deleted_at = null where order_id = $1 and id = (select id from production_order where order_id = $1 order by created_at limit 1)", [MTO_ORDER6])
}
scenarios6.push(
  {
    area: "zakazky6",
    name: "zakázka: připomenout doplatek (e-mail s odkazem, nový klíč)",
    fixture: mtoFixture6("in_production", true),
    scrub: [/em_mock_\d+/g, /paylink:\S+:\d{4}-\d{2}-\d{2}T[^"]*/g, /token=[0-9a-f]{32}/g],
    action: ({ api, fx }) => api("POST", `/admin/made-to-order/orders/${MTO_ORDER6}/actions`, { production_order_id: fx.po, action: "remind_balance" }),
    cleanup: dropPo6,
  },
  {
    area: "zakazky6",
    name: "zakázka: připomenout doplatek bez žádosti / ve špatné fázi",
    fixture: mtoFixture6("in_production", false),
    ignoreTables: ERR,
    scrub: KDY,
    action: async ({ api, fx, db }) => {
      const r1 = await api("POST", `/admin/made-to-order/orders/${MTO_ORDER6}/actions`, { production_order_id: fx.po, action: "remind_balance" })
      await db.query("update production_order set stage = 'ready_to_ship' where id = $1", [fx.po])
      return [r1, await api("POST", `/admin/made-to-order/orders/${MTO_ORDER6}/actions`, { production_order_id: fx.po, action: "remind_balance" })]
    },
    cleanup: dropPo6,
  },
)

// ── texty e-mailů: náhled ────────────────────────────────────────────────────
scenarios6.push({
  area: "emaily",
  name: "texty e-mailů: náhled (vlastní předmět, výchozí, bez služby, neznámá šablona)",
  ignoreTables: ERR,
  scrub: KDY,
  action: async ({ api }) => {
    await mockReplies([
      { route: "GET /api/internal/email/templates", status: 200, body: { templates: EMAIL_CATALOG } },
      { route: "POST /api/internal/email/render", status: 200, body: { html: "<p>náhled</p>", subject: "Z šablony", text: "náhled" } },
    ])
    const out = [
      await api("POST", "/admin/email-texty/nahled", { template: "order-placed", values: { subject: " Můj předmět ", title: "Ahoj", nic: "x" } }),
      await api("POST", "/admin/email-texty/nahled", { template: "welcome", values: {} }),
      await api("POST", "/admin/email-texty/nahled", { template: "course-reminder" }),
      await api("POST", "/admin/email-texty/nahled", { template: "nic" }),
    ]
    await mockReplies([{ route: "GET /api/internal/email/templates", status: 200, body: { templates: EMAIL_CATALOG } }])
    out.push(await api("POST", "/admin/email-texty/nahled", { template: "welcome" }))
    await mockReplies([])
    return out
  },
})
