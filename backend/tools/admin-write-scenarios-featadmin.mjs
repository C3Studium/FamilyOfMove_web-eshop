// Scénáře `rs/feat-admin` pro `admin-write-check.mjs` — poslední zápisy adminu, které Rust
// dřív posílal Meduse: akce (cílení na položky / dopravu, „kup X dostaneš Y“, nová kampaň
// v těle, rozpočet), kolekce merchant-catalog s výrobky a `metadata`, první uložení cen
// dopravy (`ensureShippingSetup`), sady (`bundled-products`) a výrobek sady / komponenty.
// Tvar jako `admin-write-scenarios.mjs`; přípravky jedinečné podle předpony strany.

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}
const first = async (db, sql, p = []) => (await db.query(sql, p)).rows[0]?.id ?? null
// Alarm z chyby Medusa podruhé neposílá (sloučení) — u chybových scénářů se zvonek nesrovnává.
const ERR = ["notification"]

export const featScenarios = []

// ── akce ─────────────────────────────────────────────────────────────────────
const dropPromos = async ({ api, prefix, db }) => {
  for (;;) {
    const r = await api("GET", `/admin/promotions?q=${prefix}&fields=id&limit=100`)
    const list = r.body?.promotions ?? []
    if (!list.length) break
    for (const p of list) await api("DELETE", `/admin/promotions/${p.id}`)
  }
  await db.query("update promotion_campaign set deleted_at = now() where campaign_identifier like $1 and deleted_at is null", [`${prefix}%`])
}
const products2 = async (db) => (await db.query("select id from product where deleted_at is null and status = 'published' order by id limit 2")).rows.map((r) => r.id)
// Čas v textu alarmu (minuta se mezi stranami může překlopit).
const KDY = [/Kdy: [^\n]*/g]
const promo = { area: "akcefa", cleanup: dropPromos, scrub: KDY }
const FIELDS = "?fields=*application_method,*application_method.target_rules,*application_method.target_rules.values,*application_method.buy_rules,*application_method.buy_rules.values,*rules,*rules.values,*campaign,*campaign.budget"

featScenarios.push(
  {
    ...promo,
    name: "akce: cílení na položky (pravidla cílení, each + max_quantity, limit)",
    fixture: async ({ db }) => ({ products: await products2(db) }),
    action: async ({ api, prefix, fx }) => [
      await api("POST", `/admin/promotions${FIELDS}`, {
        code: `${prefix}POLOZ`, type: "standard", status: "active", limit: 20,
        application_method: { type: "percentage", target_type: "items", allocation: "each", max_quantity: 2, value: 15, target_rules: [{ attribute: "items.product.id", operator: "in", values: fx.products }] },
        rules: [{ attribute: "currency_code", operator: "eq", values: "czk" }],
      }),
      await api("POST", "/admin/promotions", {
        code: `${prefix}POLOZ2`, type: "standard", is_automatic: true,
        application_method: { type: "fixed", target_type: "items", allocation: "across", value: 100, currency_code: "czk", description: "Sleva na misky", target_rules: [{ attribute: "items.product.id", operator: "eq", values: fx.products[0], description: "Miska" }] },
      }),
    ],
  },
  {
    ...promo,
    name: "akce: doprava zdarma (cílení na dopravu, once)",
    action: async ({ api, prefix }) => [
      await api("POST", `/admin/promotions${FIELDS}`, {
        code: `${prefix}DOPR`, type: "standard", status: "active",
        application_method: { type: "percentage", target_type: "shipping_methods", allocation: "once", max_quantity: 1, value: 100, target_rules: [{ attribute: "shipping_methods.shipping_option.service_zone.fulfillment_set.type", operator: "eq", values: ["shipping"] }] },
      }),
    ],
  },
  {
    ...promo,
    name: "akce: kup 2 dostaneš 1 (buyget s pravidly nákupu a cílení)",
    fixture: async ({ db }) => ({ products: await products2(db) }),
    action: async ({ api, prefix, fx }) => [
      await api("POST", `/admin/promotions${FIELDS}`, {
        code: `${prefix}BUYGET`, type: "buyget", status: "draft",
        application_method: {
          type: "percentage", target_type: "items", allocation: "each", value: 100, max_quantity: 1, apply_to_quantity: 1, buy_rules_min_quantity: 2,
          buy_rules: [{ attribute: "items.product.id", operator: "in", values: [fx.products[0]] }],
          target_rules: [{ attribute: "items.product.id", operator: "in", values: [fx.products[1]] }],
        },
      }),
    ],
  },
  {
    ...promo,
    name: "akce: nová kampaň v těle s rozpočtem za útratu (CZK) a za počet",
    action: async ({ api, prefix }) => [
      await api("POST", `/admin/promotions${FIELDS}`, {
        code: `${prefix}KAMPUT`, type: "standard", status: "active",
        campaign: { name: `${prefix} Vánoce`, campaign_identifier: `${prefix}-vanoce`, description: "Vánoční akce", starts_at: "2026-12-01T00:00:00.000Z", ends_at: "2026-12-24T23:00:00.000Z", budget: { type: "spend", currency_code: "czk", limit: 5000 } },
        application_method: { type: "fixed", target_type: "order", value: 200, currency_code: "czk", allocation: "across" },
      }),
      await api("POST", "/admin/promotions", {
        code: `${prefix}KAMPPO`, type: "standard",
        campaign: { name: `${prefix} Jaro`, campaign_identifier: `${prefix}-jaro`, budget: { type: "usage", limit: 30 } },
        application_method: { type: "percentage", target_type: "order", value: 10 },
      }),
    ],
  },
  {
    ...promo,
    name: "akce: existující kampaň s rozpočtem za útratu (campaign_id)",
    fixture: async ({ api, prefix }) => ({
      campaign: ok(await api("POST", "/admin/campaigns", { name: `${prefix} Útrata`, campaign_identifier: `${prefix}-utrata`, budget: { type: "spend", currency_code: "czk", limit: 3000 } }), "kampaň").campaign.id,
    }),
    action: async ({ api, prefix, fx }) => [
      await api("POST", `/admin/promotions${FIELDS}`, { code: `${prefix}UTRATA`, type: "standard", campaign_id: fx.campaign, application_method: { type: "percentage", target_type: "order", value: 5 } }),
    ],
  },
)
// Chyby modulu — jedna na scénář (alarm se slučuje podle cesty).
const promoErr = (name, body) => ({
  ...promo,
  name: `akce chyba: ${name}`,
  ignoreTables: ERR,
  fixture: async ({ db }) => ({ products: await products2(db) }),
  action: async ({ api, prefix, fx }) => [await api("POST", "/admin/promotions", body(prefix, fx))],
})
featScenarios.push(
  promoErr("buyget bez pravidel cílení", (p, fx) => ({ code: `${p}E1`, type: "buyget", application_method: { type: "percentage", target_type: "items", allocation: "each", value: 100, max_quantity: 1, apply_to_quantity: 1, buy_rules_min_quantity: 2, buy_rules: [{ attribute: "items.product.id", operator: "in", values: [fx.products[0]] }] } })),
  promoErr("položky bez allocation", (p) => ({ code: `${p}E2`, type: "standard", application_method: { type: "percentage", target_type: "items", value: 10 } })),
  promoErr("across s max_quantity", (p) => ({ code: `${p}E3`, type: "standard", application_method: { type: "percentage", target_type: "items", allocation: "across", max_quantity: 3, value: 10 } })),
  promoErr("each bez max_quantity", (p) => ({ code: `${p}E4`, type: "standard", application_method: { type: "fixed", currency_code: "czk", target_type: "shipping_methods", allocation: "each", value: 10 } })),
  promoErr("procento nad 100", (p) => ({ code: `${p}E5`, type: "standard", application_method: { type: "percentage", target_type: "order", value: 120 } })),
  promoErr("pravidla cílení u objednávky", (p, fx) => ({ code: `${p}E6`, type: "standard", application_method: { type: "percentage", target_type: "order", value: 10, target_rules: [{ attribute: "items.product.id", operator: "in", values: fx.products }] } })),
  promoErr("kampaň v těle s jinou měnou rozpočtu", (p) => ({ code: `${p}E7`, type: "standard", campaign: { name: `${p} EUR`, campaign_identifier: `${p}-eur`, budget: { type: "spend", currency_code: "eur", limit: 100 } }, application_method: { type: "fixed", target_type: "order", value: 50, currency_code: "czk" } })),
  promoErr("neexistující kampaň", (p) => ({ code: `${p}E8`, type: "standard", campaign_id: "procamp_01NEEXISTUJE00000000000000", application_method: { type: "percentage", target_type: "order", value: 10 } })),
  promoErr("pravidla nákupu u standardní akce", (p, fx) => ({ code: `${p}E9`, type: "standard", application_method: { type: "percentage", target_type: "items", allocation: "across", value: 10, buy_rules: [{ attribute: "items.product.id", operator: "in", values: fx.products }], target_rules: [{ attribute: "items.product.id", operator: "in", values: fx.products }] } })),
  promoErr("buyget max_quantity menší než apply_to_quantity", (p, fx) => ({ code: `${p}E10`, type: "buyget", application_method: { type: "percentage", target_type: "items", allocation: "each", value: 100, max_quantity: 1, apply_to_quantity: 2, buy_rules_min_quantity: 2, buy_rules: [{ attribute: "items.product.id", operator: "in", values: [fx.products[0]] }], target_rules: [{ attribute: "items.product.id", operator: "in", values: [fx.products[1]] }] } })),
)

// ── sady (bundled-products) ─────────────────────────────────────────────────────
/** Komponenta: vlastní výrobek se dvěma variantami (cena v CZK). */
const component = async (api, prefix, n) =>
  ok(
    await api("POST", "/admin/products?fields=id,*variants", {
      title: `${prefix} Komponenta ${n}`,
      handle: `${prefix}-komp-${n}`,
      status: "published",
      options: [{ title: "Barva", values: ["modrá", "zelená"] }],
      variants: [
        { title: "Modrá", options: { Barva: "modrá" }, prices: [{ currency_code: "czk", amount: 300 + n * 100 }], manage_inventory: false },
        { title: "Zelená", options: { Barva: "zelená" }, prices: [{ currency_code: "czk", amount: 350 + n * 100 }], manage_inventory: false },
      ],
    }),
    "komponenta",
  ).product
/** Tělo sady jako admin (`create-bundled-product.tsx`). */
const bundleBody = (prefix, comps, extra = {}) => ({
  title: `${prefix} Sada`,
  pricing_mode: "component_sum_discount",
  discount_percentage: 10,
  product: {
    title: `${prefix} Sada`, subtitle: null, description: "Dvě misky v sadě", handle: `${prefix}-sada`, material: null, discountable: true, status: "published",
    images: [{ url: "https://img.test/sada.jpg" }], thumbnail: "https://img.test/sada.jpg",
    options: [{ title: "Default", values: ["default"] }],
    variants: [{ title: `${prefix} Sada`, prices: [], options: { Default: "default" }, manage_inventory: false }],
  },
  items: [
    { product_id: comps[0].id, quantity: 2, display_order: 0, variant_mode: "customer_selects" },
    { product_id: comps[1].id, quantity: 1, display_order: 1, variant_mode: "fixed_variant", variant_id: comps[1].variants[0].id },
  ],
  ...extra,
})
const comps2 = async ({ api, prefix }) => ({ comps: [await component(api, prefix, 1), await component(api, prefix, 2)] })
const dropBundles = async ({ api, prefix, db }) => {
  const r = await api("GET", "/admin/bundled-products?limit=200")
  for (const b of r.body?.bundled_products ?? []) if (String(b.title).includes(prefix)) await api("DELETE", `/admin/bundled-products/${b.id}`)
  for (const p of (await db.query("select id from product where handle like $1 and deleted_at is null", [`${prefix}%`])).rows) await api("DELETE", `/admin/products/${p.id}`)
}
const sada = { area: "sady", cleanup: dropBundles, scrub: KDY, sortArrays: ["items", "variants", "options", "values"] }
const bundleOf = (res) => (Array.isArray(res) ? res : [res]).map((r) => r.body?.bundled_product).find(Boolean)
featScenarios.push(
  {
    ...sada,
    name: "sada: založit (sleva z komponent, pevná varianta přes variant_id) + detail",
    fixture: comps2,
    action: async ({ api, prefix, fx }) => {
      const c = await api("POST", "/admin/bundled-products", bundleBody(prefix, fx.comps))
      return [c, await api("GET", `/admin/bundled-products/${c.body?.bundled_product?.id}`)]
    },
  },
  {
    ...sada,
    name: "sada: upravit (název, cena, výrobek, položky nahradit)",
    fixture: async (a) => {
      const fx = await comps2(a)
      return { ...fx, bundle: ok(await a.api("POST", "/admin/bundled-products", bundleBody(a.prefix, fx.comps)), "sada").bundled_product }
    },
    action: async ({ api, prefix, fx }) => [
      await api("PATCH", `/admin/bundled-products/${fx.bundle.id}`, {
        title: `${prefix} Sada nová`,
        pricing_mode: "fixed_price",
        discount_percentage: null,
        product: { title: `${prefix} Sada nová`, subtitle: "Výhodně", description: null, handle: `${prefix}-sada`, material: "kamenina", discountable: false, status: "published", images: [{ url: "https://img.test/sada2.jpg" }], thumbnail: "https://img.test/sada2.jpg" },
        items: [
          { product_id: fx.comps[1].id, quantity: 3, display_order: 0, variant_mode: "customer_selects" },
          { product_id: fx.comps[0].id, quantity: 1, display_order: 1, variant_mode: "fixed_variant", fixed_variant_id: fx.comps[0].variants[1].id },
        ],
      }),
      // `sync-discountable` (product.updated) vrátí `discountable` výrobku sady na true až po
      // odpovědi — Medusa i Rust na pozadí; bez chvíle mezi zápisy rozhodne, kdo odpoví rychleji.
      await new Promise((r) => setTimeout(r, 1500)).then(() => api("PATCH", `/admin/bundled-products/${fx.bundle.id}`, { discount_percentage: 25, pricing_mode: "component_sum_discount" })),
    ],
  },
  {
    ...sada,
    name: "sada: smazat (výrobek sady, položky, odkazy)",
    fixture: async (a) => {
      const fx = await comps2(a)
      return { ...fx, bundle: ok(await a.api("POST", "/admin/bundled-products", bundleBody(a.prefix, fx.comps)), "sada").bundled_product }
    },
    action: ({ api, fx }) => api("DELETE", `/admin/bundled-products/${fx.bundle.id}`),
  },
  {
    ...sada,
    name: "sada chyba: pevná varianta cizího výrobku",
    ignoreTables: ERR,
    fixture: comps2,
    action: async ({ api, prefix, fx }) => [
      await api("POST", "/admin/bundled-products", bundleBody(prefix, fx.comps, { items: [{ product_id: fx.comps[0].id, quantity: 1, variant_mode: "fixed_variant", fixed_variant_id: fx.comps[1].variants[0].id }] })),
    ],
  },
  {
    ...sada,
    name: "sada chyba: neexistující výrobek v úpravě",
    ignoreTables: ERR,
    fixture: async (a) => {
      const fx = await comps2(a)
      return { ...fx, bundle: ok(await a.api("POST", "/admin/bundled-products", bundleBody(a.prefix, fx.comps)), "sada").bundled_product }
    },
    action: async ({ api, fx }) => [await api("PATCH", `/admin/bundled-products/${fx.bundle.id}`, { items: [{ product_id: "prod_01NEEXISTUJE0000000000000", quantity: 1 }] })],
  },
  {
    ...sada,
    name: "výrobek: smazat komponentu sady a výrobek sady (odkazy sady)",
    ignoreChangedIds: ["price_set", "product_product_option_value", "product_shipping_profile"],
    fixture: async (a) => {
      const fx = await comps2(a)
      return { ...fx, bundle: ok(await a.api("POST", "/admin/bundled-products", bundleBody(a.prefix, fx.comps)), "sada").bundled_product }
    },
    action: async ({ api, fx }) => [await api("DELETE", `/admin/products/${fx.comps[1].id}`), await api("DELETE", `/admin/products/${fx.bundle.product.id}`), await api("GET", `/admin/bundled-products/${fx.bundle.id}`)],
  },
)

// ── kolekce merchant-catalog s výrobky a metadaty ────────────────────────────────
/** Dva vlastní výrobky (přesun do kolekce nesmí sahat na sdílené výrobky). */
const ownProducts = async (api, prefix) => [await component(api, `${prefix}c`, 1), await component(api, `${prefix}c`, 2)]
const dropCollections = async ({ api, prefix, db }) => {
  const ids = (await db.query("select id from product_collection where handle like $1 and deleted_at is null", [`${prefix}%`])).rows.map((r) => r.id)
  for (const id of ids) {
    await db.query("delete from collection_category_assignment where collection_id = $1", [id])
    await db.query("delete from collection_profile where collection_id = $1", [id])
    await db.query("update product set collection_id = null where collection_id = $1", [id])
    await db.query("update product_collection set deleted_at = now() where id = $1", [id])
  }
  for (const p of (await db.query("select id from product where handle like $1 and deleted_at is null", [`${prefix}%`])).rows) await api("DELETE", `/admin/products/${p.id}`)
}
const kol = { area: "kolekcefa", cleanup: dropCollections }
featScenarios.push(
  {
    ...kol,
    name: "kolekce: založit s výrobky a metadaty",
    fixture: async ({ api, prefix }) => ({ products: await ownProducts(api, prefix) }),
    action: async ({ api, prefix, fx }) => [
      await api("POST", "/admin/merchant-catalog/collections", { title: `${prefix} S výrobky`, handle: `${prefix}-s-vyrobky`, product_ids: fx.products.map((p) => p.id), metadata: { zdroj: "admin", poradi: 2 }, profile: { description: "Kolekce s výrobky" } }),
    ],
  },
  {
    ...kol,
    name: "kolekce: úprava výrobků a metadat (nahradit, vyprázdnit)",
    fixture: async ({ api, prefix }) => {
      const products = await ownProducts(api, prefix)
      const coll = ok(await api("POST", "/admin/merchant-catalog/collections", { title: `${prefix} Kolekce`, handle: `${prefix}-kolekce`, product_ids: [products[0].id], metadata: { a: 1 } }), "kolekce").collection
      return { products, coll }
    },
    action: async ({ api, fx }) => [
      await api("PATCH", `/admin/merchant-catalog/collections/${fx.coll.id}`, { product_ids: [fx.products[1].id], metadata: { b: 2 } }),
      await api("PATCH", `/admin/merchant-catalog/collections/${fx.coll.id}`, { product_ids: [], metadata: null }),
    ],
  },
  {
    ...kol,
    name: "kolekce: smazat kolekci s výrobky",
    fixture: async ({ api, prefix }) => {
      const products = await ownProducts(api, prefix)
      return { products, coll: ok(await api("POST", "/admin/merchant-catalog/collections", { title: `${prefix} Ke smazání`, handle: `${prefix}-ke-smazani`, product_ids: products.map((p) => p.id) }), "kolekce").collection }
    },
    action: ({ api, fx }) => api("DELETE", `/admin/merchant-catalog/collections/${fx.coll.id}`),
  },
)

// ── první uložení cen dopravy (`ensureShippingSetup`) ───────────────────────────
// Zdrojová DB (`eshop`) je v původním stavu (pevné ceny, samostatná „Křehké“, chybí Balíkovna na adresu
// a dopis). Přípravek každé strany ten stav obnoví v kopii ze snímku zdroje:
// řádky voleb ČP a jejich pravidel, typů, odkazů na sady cen, sad cen a cen.
// `$W` = které volby: ve zdroji jen platné (nesmazané), v kopii platné + ty ze snímku.
const SETUP_TABLES = [
  ["shipping_option", "select o.* from shipping_option o where $W"],
  ["shipping_option_rule", "select r.* from shipping_option_rule r join shipping_option o on o.id = r.shipping_option_id where $W"],
  ["shipping_option_type", "select t.* from shipping_option_type t join shipping_option o on o.shipping_option_type_id = t.id where $W"],
  ["shipping_option_price_set", "select l.* from shipping_option_price_set l join shipping_option o on o.id = l.shipping_option_id where $W"],
  ["price_set", "select ps.* from price_set ps join shipping_option_price_set l on l.price_set_id = ps.id join shipping_option o on o.id = l.shipping_option_id where $W"],
  ["price", "select p.* from price p join shipping_option_price_set l on l.price_set_id = p.price_set_id join shipping_option o on o.id = l.shipping_option_id where $W"],
  ["price_rule", "select pr.* from price_rule pr join price p on p.id = pr.price_id join shipping_option_price_set l on l.price_set_id = p.price_set_id join shipping_option o on o.id = l.shipping_option_id where $W"],
]
const CP = "o.provider_id like 'ceska-posta%'"
// Výchozí stav („před prvním uložením“) se bere ze zdrojové databáze kopie (`eshop`, jen
// čtení) — kopie po prvním běhu už dorovnaná je. Přípravek ho do kopie vrátí: řádky, které
// ve zdroji nejsou, smaže, ostatní přepíše (chybějící založí).
// Zdroj mezitím mění souběžní agenti (zkušební volby v nových zónách, smazané a založené znovu) —
// snímek proto bere jen platné volby ČP, které kopie už zná (jinak cizí klíč na zónu, kterou kopie
// nemá), a v kopii se ruší jen řádky platných voleb a voleb ze snímku (staré smazané zůstanou).
let setupSnapshot = null
const restoreShippingSetup = async ({ db }) => {
  if (!setupSnapshot) {
    const { connect } = await import("./admin-write-db.mjs")
    const src = await connect(String(db.connectionParameters ? `postgres://${db.connectionParameters.user}:${db.connectionParameters.password}@${db.connectionParameters.host}:${db.connectionParameters.port}/eshop` : process.env.AW_SOURCE_DB))
    const known = (await db.query(`select o.id from shipping_option o where ${CP}`)).rows.map((r) => r.id)
    setupSnapshot = {}
    for (const [t, sql] of SETUP_TABLES) setupSnapshot[t] = (await src.query(sql.replace("$W", `${CP} and o.deleted_at is null and o.id = any($1)`), [known])).rows
    await src.end()
    // Zdroj musí být „před prvním uložením“ (jinak scénář nic neověří).
    if (!setupSnapshot.shipping_option.some((o) => o.data?.id === "cp-fragile" && !o.deleted_at)) throw new Error("zdrojová DB už má dorovnané volby dopravy")
  }
  const snapIds = setupSnapshot.shipping_option.map((o) => o.id)
  // Nejdřív posbírat, co smazat (dotazy jdou přes volbu), pak mazat v pořadí cizích klíčů;
  // typ jen nepoužívaný (sdílí ho i staré smazané volby).
  const drop = {}
  for (const [t, sql] of SETUP_TABLES) {
    const keep = new Set(setupSnapshot[t].map((r) => r.id))
    drop[t] = (await db.query(sql.replace("$W", `${CP} and (o.deleted_at is null or o.id = any($1))`), [snapIds])).rows.map((r) => r.id).filter((id) => !keep.has(id))
  }
  for (const t of ["price_rule", "price", "shipping_option_price_set", "price_set", "shipping_option_rule", "shipping_option"]) {
    for (const id of new Set(drop[t])) await db.query(`delete from "${t}" where id = $1`, [id])
  }
  for (const id of new Set(drop.shipping_option_type)) await db.query(`delete from shipping_option_type t where id = $1 and not exists (select 1 from shipping_option o where o.shipping_option_type_id = t.id)`, [id])
  for (const t of ["shipping_option_type", "shipping_option", "shipping_option_rule", "price_set", "shipping_option_price_set", "price", "price_rule"]) {
    for (const r of setupSnapshot[t]) {
      const cols = Object.keys(r).map((c) => `"${c}"`).join(", ")
      const u = await db.query(`update "${t}" set (${cols}) = (select ${cols} from json_populate_record(null::"${t}", $1::json)) where id = $2`, [JSON.stringify(r), r.id])
      if (!u.rowCount) await db.query(`insert into "${t}" (${cols}) select ${cols} from json_populate_record(null::"${t}", $1::json)`, [JSON.stringify(r)])
    }
  }
  return {}
}
featScenarios.push({
  area: "dopravafa",
  name: "ceny dopravy: první uložení dorovná volby (smaže Křehké, založí Balíkovnu na adresu a dopis, přepne na vypočtenou)",
  fixture: restoreShippingSetup,
  action: ({ api }) =>
    api("POST", "/admin/shipping-rates", { posta: { small: 119, large: 189, fragile: 49 }, balikovna_adresa: { small: 109, large: 169, fragile: 39 }, balikovna_box: { price: 79 }, dopis: { price: 59 } }),
})

// ── reklamace a zrušení: víc zakázek, balíček po komponentách ─────────────────────
import { CARD, placeOrder, common as claimCommon } from "./admin-write-scenarios-claims.mjs"
import { SO } from "./admin-write-scenarios-fulfil.mjs"
const MTO_V = "variant_01M915H0KJCKSVSKWX589638SJ"
const V1C = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"
const claimFa = {
  ...claimCommon,
  area: "claimsfa",
  scrub: [...claimCommon.scrub, /-2026-\d+/g, /protokol-[a-z0-9-]+\.pdf/g, /X-Amz-[A-Za-z]+=[^&"]+/g, /[0-9a-f]{10}(?=:20\d\d-)/g, /(?<=[a-z]-)[0-9a-f]{10}\b/g],
  ignoreKeys: [...claimCommon.ignoreKeys, "order_display_id", "stage_changed_by", "by"],
  ignoreCalls: [/^\/api\/internal\/pdf\/render/],
}
/** Žádost zapsaná rovnou do DB; `lines` = [{item, quantity}] (řádky objednávky). */
async function claimOn(a, fx, lines, { kind = "odstoupeni", status = "approved", resolution = "refund" } = {}) {
  const id = `${a.prefix}rr`
  const li = lines.map(({ item, quantity }) => {
    const unit = Math.round((item.total / item.quantity) * 100) / 100
    return { line_item_id: item.id, title: item.product_title ?? item.title, variant_title: item.variant_title ?? null, thumbnail: item.thumbnail ?? null, quantity, unit_price: unit, total: Math.round(unit * quantity * 100) / 100, currency_code: "czk" }
  })
  await a.db.query(
    `insert into return_request (id, order_id, order_display_id, email, customer_name, reason, kind, line_items, status, resolution, protocol_number, channel, submitted_at, created_at, updated_at)
     values ($1, $2, $3, $4, 'Rs Fa', 'Rozmyslel jsem si to (rs-feat-admin).', $5, $6, $7, $8, $9, 'online', now(), now(), now())`,
    [id, fx.order, String(fx.display_id), fx.email, kind, JSON.stringify(li), status, resolution, `ODS-2026-${fx.display_id}`],
  )
  return { ...fx, rr: id }
}
const orderView = async (a, id) => ok(await a.api("GET", `/admin/orders/${id}?fields=id,display_id,email,*items`), "order").order

/** Zakázka zaplacená kartou + druhá zakázka téže objednávky (kopie bez řádku, záloha zaplacená). */
async function twoCommissions(a, { mixed = true } = {}) {
  const lines = [{ variant_id: MTO_V, quantity: 1, metadata: { made_to_order: { specification: "" } } }, ...(mixed ? [{ variant_id: V1C, quantity: 1 }] : [])]
  const id = await placeOrder(a, { lines, shipping: SO.address, madeToOrder: true, ...CARD, sessionData: { ...CARD.sessionData, delivery: "HOME_DELIVERY" } })
  for (let i = 0; i < 40; i++) {
    if ((await a.db.query("select 1 from production_order where order_id = $1 and deleted_at is null", [id])).rows.length) break
    await new Promise((r) => setTimeout(r, 250))
  }
  await new Promise((r) => setTimeout(r, 2500))
  const base = (await a.db.query("select id from production_order where order_id = $1 and deleted_at is null order by created_at limit 1", [id])).rows[0].id
  const copy = `01${a.prefix.toUpperCase().replace(/[^0-9A-Z]/g, "").padEnd(24, "0").slice(0, 24)}`
  const cols = (await a.db.query("select column_name from information_schema.columns where table_name = 'production_order' and column_name not in ('id','line_item_id','created_at','updated_at','deleted_at')")).rows.map((r) => `"${r.column_name}"`)
  await a.db.query(`insert into production_order (id, line_item_id, created_at, updated_at, ${cols.join(",")}) select $1, null, now() + interval '1 second', now(), ${cols.join(",")} from production_order where id = $2`, [copy, base])
  await a.db.query(
    `insert into production_payment_request (id, type, status, amount, raw_amount, currency_code, idempotency_key, production_order_id, paid_at)
     values ($1, 'deposit', 'paid', 300, '{"value":"300","precision":20}', 'czk', $2, $3, now())`,
    [`${copy.slice(0, 20)}DEP000`, `fa-dep-${a.prefix}`, copy],
  )
  const o = await orderView(a, id)
  return { order: id, display_id: o.display_id, email: o.email, items: o.items, copy }
}
const mtoItem = (fx) => fx.items.find((i) => i.variant_id === MTO_V)
featScenarios.push(
  {
    ...claimFa,
    name: "víc zakázek: detail žádosti (součet zakázek)",
    fixture: async (a) => {
      const fx = await twoCommissions(a)
      return claimOn(a, fx, [{ item: mtoItem(fx), quantity: 1 }], { kind: "reklamace" })
    },
    extraIds: ({ fx }) => ({ copy: fx.copy }),
    action: ({ api, fx }) => api("GET", `/admin/return-requests/${fx.rr}/detail`),
  },
  {
    ...claimFa,
    name: "víc zakázek: vrátit řádek zakázky bez production_order_id (strop ze součtu)",
    fixture: async (a) => {
      const fx = await twoCommissions(a)
      return claimOn(a, fx, [{ item: mtoItem(fx), quantity: 1 }], { kind: "reklamace" })
    },
    extraIds: ({ fx }) => ({ copy: fx.copy }),
    action: ({ api, fx }) => api("POST", `/admin/return-requests/${fx.rr}/refund`, { lines: [{ type: "item", line_item_id: mtoItem(fx).id, quantity: 1 }], skip_goods_check: true }),
  },
  {
    ...claimFa,
    name: "víc zakázek: záloha bez production_order_id → zakázka podle řádku žádosti",
    fixture: async (a) => {
      const fx = await twoCommissions(a)
      return claimOn(a, fx, [{ item: mtoItem(fx), quantity: 1 }], { kind: "reklamace" })
    },
    extraIds: ({ fx }) => ({ copy: fx.copy }),
    action: ({ api, fx }) => api("POST", `/admin/return-requests/${fx.rr}/refund`, { scope: "deposit", skip_goods_check: true }),
  },
  {
    ...claimFa,
    ignoreTables: [...(claimFa.ignoreTables ?? []), "notification"],
    name: "víc zakázek: záloha, žádost bez řádku zakázky → 400 (uveďte production_order_id)",
    fixture: async (a) => {
      const fx = await twoCommissions(a)
      return claimOn(a, fx, [{ item: fx.items.find((i) => i.variant_id === V1C), quantity: 1 }], { kind: "reklamace" })
    },
    extraIds: ({ fx }) => ({ copy: fx.copy }),
    action: ({ api, fx }) => api("POST", `/admin/return-requests/${fx.rr}/refund`, { scope: "deposit", skip_goods_check: true }),
  },
)

/** Objednávka s balíčkem jako jedním řádkem (výrobek sady s cenou), zaplacená kartou. */
async function bundleOrder(a) {
  const comps = [await component(a.api, a.prefix, 1), await component(a.api, a.prefix, 2)]
  const body = bundleBody(a.prefix, comps)
  body.product.variants[0].prices = [{ currency_code: "czk", amount: 1000 }]
  const bundle = ok(await a.api("POST", "/admin/bundled-products", body), "sada").bundled_product
  const variant = ok(await a.api("GET", `/admin/products/${bundle.product.id}?fields=id,*variants`), "výrobek sady").product.variants[0].id
  const id = await placeOrder(a, { lines: [{ variant_id: variant, quantity: 2 }, { variant_id: V1C, quantity: 1 }], shipping: SO.address, ...CARD })
  await new Promise((r) => setTimeout(r, 2500))
  const o = await orderView(a, id)
  return { order: id, display_id: o.display_id, email: o.email, items: o.items, comps, bundle: bundle.id, bundleVariant: variant }
}
const bundleItem = (fx) => fx.items.find((i) => i.variant_id === fx.bundleVariant)
const claimBundle = { ...claimFa, cleanup: dropBundles, extraIds: ({ fx }) => ({ c1: fx.comps?.[0]?.id, c2: fx.comps?.[1]?.id, sada: fx.bundle }) }
featScenarios.push(
  {
    ...claimBundle,
    name: "balíček: detail žádosti s komponentami (poměrná cena, pevná varianta)",
    fixture: async (a) => {
      const fx = await bundleOrder(a)
      return claimOn(a, fx, [{ item: bundleItem(fx), quantity: 1 }], { kind: "reklamace" })
    },
    action: ({ api, fx }) => api("GET", `/admin/return-requests/${fx.rr}/detail`),
  },
  {
    ...claimBundle,
    name: "balíček: vrátit komponentu v košíku (+ detail po vrácení)",
    fixture: async (a) => {
      const fx = await bundleOrder(a)
      return claimOn(a, fx, [{ item: bundleItem(fx), quantity: 1 }], { kind: "reklamace" })
    },
    action: async ({ api, fx }) => [
      await api("POST", `/admin/return-requests/${fx.rr}/refund`, { lines: [{ type: "component", line_item_id: bundleItem(fx).id, product_id: fx.comps[0].id, quantity: 2 }], skip_goods_check: true }),
      await api("GET", `/admin/return-requests/${fx.rr}/detail`),
    ],
  },
  {
    ...claimBundle,
    ignoreTables: [...(claimFa.ignoreTables ?? []), "notification"],
    name: "balíček chyba: víc kusů komponenty, než jde vrátit",
    fixture: async (a) => {
      const fx = await bundleOrder(a)
      return claimOn(a, fx, [{ item: bundleItem(fx), quantity: 1 }], { kind: "reklamace" })
    },
    action: ({ api, fx }) => api("POST", `/admin/return-requests/${fx.rr}/refund`, { lines: [{ type: "component", line_item_id: bundleItem(fx).id, product_id: fx.comps[1].id, quantity: 3 }], skip_goods_check: true }),
  },
)

// ── chyby, které dřív šly Meduse (rs/feat-admin, bez přeposílání) ────────────────
featScenarios.push(
  {
    ...promo,
    ignoreTables: ERR,
    name: "akce chyba: obsazený kód",
    fixture: async ({ api, prefix }) => ({ p: ok(await api("POST", "/admin/promotions", { code: `${prefix}DUP`, type: "standard", application_method: { type: "percentage", target_type: "order", value: 5 } }), "akce").promotion.id }),
    action: ({ api, prefix }) => api("POST", "/admin/promotions", { code: `${prefix}DUP`, type: "standard", application_method: { type: "percentage", target_type: "order", value: 7 } }),
  },
  {
    ...promo,
    ignoreTables: ERR,
    name: "akce chyba: obsazený identifikátor kampaně v těle",
    fixture: async ({ api, prefix }) => ({ c: ok(await api("POST", "/admin/campaigns", { name: `${prefix} K`, campaign_identifier: `${prefix}-dupk` }), "kampaň").campaign.id }),
    action: ({ api, prefix }) => api("POST", "/admin/promotions", { code: `${prefix}DUPK`, type: "standard", campaign: { name: "x", campaign_identifier: `${prefix}-dupk` }, application_method: { type: "percentage", target_type: "order", value: 7 } }),
  },
  {
    ...promo,
    ignoreTables: ERR,
    name: "akce chyba: úprava obsazeným kódem",
    fixture: async ({ api, prefix }) => {
      const mk = async (c) => ok(await api("POST", "/admin/promotions", { code: c, type: "standard", application_method: { type: "percentage", target_type: "order", value: 5 } }), "akce").promotion.id
      return { a: await mk(`${prefix}UA`), b: await mk(`${prefix}UB`) }
    },
    action: ({ api, prefix, fx }) => api("POST", `/admin/promotions/${fx.b}`, { code: `${prefix}UA` }),
  },
  { ...promo, ignoreTables: ERR, name: "akce chyba: úprava neexistující", action: ({ api }) => api("POST", "/admin/promotions/promo_01NEEXISTUJE0000000000000", { status: "active" }) },
  { ...sada, ignoreTables: ERR, name: "sada chyba: úprava neexistující", action: ({ api }) => api("PATCH", "/admin/bundled-products/01NEEXISTUJE00000000000000", { title: "x" }) },
)
