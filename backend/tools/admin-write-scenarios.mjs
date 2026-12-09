// Scénáře pro `admin-write-check.mjs` — skutečné akce adminu s tělem, jaké posílá
// admin UI (Medusa dashboard + rozšíření projektu `backend/src/admin/**`).
//
// Scénář: { area, name, fixture({api, prefix, db}) → fx, action({api, fx, prefix}) → odpověď
// nebo pole odpovědí, cleanup?, ignoreKeys?, ignoreTables?, scrub? }.
// Přípravek jde vždy přes Medusu; akce na stranu A (Medusa) a B (Rust).

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

let shared
async function base(api) {
  if (shared) return shared
  const stores = ok(await api("GET", "/admin/stores?fields=id,default_sales_channel_id,default_location_id"), "stores").stores
  const profiles = ok(await api("GET", "/admin/shipping-profiles?limit=100"), "profiles").shipping_profiles
  const cats = ok(await api("GET", "/admin/product-categories?limit=100&fields=id,name,handle,is_active"), "cats").product_categories
  const cols = ok(await api("GET", "/admin/collections?limit=100&fields=id,title"), "cols").collections
  const locs = ok(await api("GET", "/admin/stock-locations?limit=10&fields=id,name"), "locs").stock_locations
  shared = {
    channel: stores[0].default_sales_channel_id,
    location: stores[0].default_location_id ?? locs[0]?.id,
    profile: (profiles.find((p) => p.type === "default") ?? profiles[0]).id,
    profiles,
    categories: cats,
    collections: cols,
  }
  return shared
}

/** Výrobek jako ze stránky „Nový produkt“ (`routes/novy-produkt/page.tsx`). */
export function newProductBody(b, prefix, extra = {}) {
  return {
    title: `${prefix} Hrnek`,
    status: "draft",
    shipping_profile_id: b.profile,
    sales_channels: [{ id: b.channel }],
    ...(b.collections[0] ? { collection_id: b.collections[0].id } : {}),
    categories: b.categories.slice(0, 1).map((c) => ({ id: c.id })),
    options: [{ title: "Provedení", values: ["Standardní"] }],
    variants: [
      {
        title: "Standardní",
        manage_inventory: true,
        allow_backorder: true,
        options: { Provedení: "Standardní" },
        prices: [{ currency_code: "czk", amount: 450 }],
      },
    ],
    ...extra,
  }
}

/** Přípravek: výrobek s jednou variantou a cenou v Kč a €. */
async function productFixture({ api, prefix }, extra = {}) {
  const b = await base(api)
  const body = newProductBody(b, prefix, {
    handle: `${prefix}-hrnek`,
    description: "Točený hrnek",
    images: [{ url: `https://img.test/${prefix}/a.jpg` }, { url: `https://img.test/${prefix}/b.jpg` }],
    thumbnail: `https://img.test/${prefix}/a.jpg`,
    metadata: { puvod: "dílna", rozmer: "10 cm" },
    ...extra,
  })
  body.variants[0].prices = [
    { currency_code: "czk", amount: 450 },
    { currency_code: "eur", amount: 18 },
  ]
  body.variants[0].sku = `${prefix}-SKU`
  const product = ok(await api("POST", "/admin/products?fields=*variants,*variants.prices,*images,*options,*options.values", body), "fixture product").product
  const variant = product.variants[0]
  const inv = ok(await api("GET", `/admin/products/${product.id}/variants/${variant.id}?fields=id,*inventory_items`), "variant").variant
  return { product, variant, inventoryItemId: inv.inventory_items?.[0]?.inventory_item_id, b }
}

async function deleteProduct({ api, fx }) {
  if (fx?.product?.id) await api("DELETE", `/admin/products/${fx.product.id}`)
}

const P = "product"
export const scenarios = [
  // ── výrobky ────────────────────────────────────────────────────────────────
  {
    area: P,
    name: "vytvořit výrobek (Nový produkt)",
    fixture: async ({ api }) => ({ b: await base(api) }),
    action: ({ api, fx, prefix }) => api("POST", "/admin/products", newProductBody(fx.b, prefix)),
    cleanup: async ({ api, prefix }) => {
      const r = await api("GET", `/admin/products?q=${prefix}&fields=id`)
      for (const p of r.body.products ?? []) await api("DELETE", `/admin/products/${p.id}`)
    },
  },
  {
    area: P,
    name: "zveřejnit výrobek (status)",
    fixture: productFixture,
    action: ({ api, fx }) => api("POST", `/admin/products/${fx.product.id}`, { status: "published" }),
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "upravit název, popis, materiál, hmotnost, metadata",
    fixture: productFixture,
    action: ({ api, fx, prefix }) =>
      api("POST", `/admin/products/${fx.product.id}`, {
        title: `${prefix} Hrnek velký`,
        description: "Nový popis",
        material: "kamenina",
        weight: 450,
        metadata: { rozmer: "12 cm", novy: true },
      }),
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "zařazení: kolekce + kategorie",
    fixture: productFixture,
    action: ({ api, fx }) =>
      api("POST", `/admin/products/${fx.product.id}`, {
        collection_id: fx.b.collections[1]?.id ?? null,
        categories: fx.b.categories.slice(1, 3).map((c) => ({ id: c.id })),
      }),
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "fotky: přidat, přeřadit, odebrat + náhled",
    fixture: productFixture,
    action: ({ api, fx, prefix }) =>
      api("POST", `/admin/products/${fx.product.id}`, {
        images: [
          { id: fx.product.images.find((i) => i.url.endsWith("b.jpg")).id, url: fx.product.images.find((i) => i.url.endsWith("b.jpg")).url },
          { url: `https://img.test/${prefix}/c.jpg` },
        ],
        thumbnail: `https://img.test/${prefix}/c.jpg`,
      }),
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "profil dopravy",
    fixture: productFixture,
    action: ({ api, fx }) =>
      api("POST", `/admin/products/${fx.product.id}`, {
        shipping_profile_id: (fx.b.profiles.find((p) => p.id !== fx.b.profile) ?? fx.b.profiles[0]).id,
      }),
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "smazat výrobek",
    fixture: productFixture,
    action: ({ api, fx }) => api("DELETE", `/admin/products/${fx.product.id}`),
  },
  {
    area: P,
    name: "cena varianty (Kč + ostatní měny)",
    fixture: productFixture,
    action: ({ api, fx }) =>
      api("POST", `/admin/products/${fx.product.id}/variants/${fx.variant.id}`, {
        prices: [
          { currency_code: "czk", amount: 520 },
          { currency_code: "eur", amount: 18 },
        ],
      }),
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "varianty hromadně: prodej bez skladu",
    fixture: productFixture,
    action: ({ api, fx }) =>
      api("POST", `/admin/products/${fx.product.id}/variants/batch`, { update: [{ id: fx.variant.id, allow_backorder: false }] }),
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "varianta: SKU, sklad, rozměry",
    fixture: productFixture,
    action: ({ api, fx, prefix }) =>
      api("POST", `/admin/products/${fx.product.id}/variants/${fx.variant.id}`, {
        sku: `${prefix}-SKU2`,
        manage_inventory: true,
        weight: 300,
        title: "Velký",
      }),
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "zveřejnit výrobek bez SKU (product-sku doplní ES-…)",
    fixture: (a) => productFixture(a).then(async (fx) => {
      await a.api("POST", `/admin/products/${fx.product.id}/variants/${fx.variant.id}`, { sku: null })
      return fx
    }),
    action: ({ api, fx }) => api("POST", `/admin/products/${fx.product.id}`, { status: "published" }),
    scrub: [/ES-\d{4,}/g],
    cleanup: deleteProduct,
  },
  {
    area: P,
    name: "upravit výrobek s neznámým polem (→ Medusa, chyba validace)",
    fixture: productFixture,
    action: ({ api, fx }) => api("POST", `/admin/products/${fx.product.id}`, { title: "x", neznamy: 1 }),
    errorAlarms: true,
    cut: true,
    cleanup: deleteProduct,
  },
  // ── Produkty+ (workbench) ──────────────────────────────────────────────────
  {
    area: "workbench",
    name: "příznaky výrobku: bez slev. kódů, rozměry, prázdná poznámka",
    fixture: productFixture,
    action: ({ api, fx }) =>
      api("POST", `/admin/workbench/products/${fx.product.id}/flags`, { no_promo: true, dimensions: "  10 × 12 cm ", backorder_note: "", fragile: true }),
    cleanup: deleteProduct,
  },
  {
    area: "workbench",
    name: "příznaky výrobku: výprodej, balné, velikost zásilky",
    fixture: productFixture,
    action: ({ api, fx }) =>
      api("POST", `/admin/workbench/products/${fx.product.id}/flags`, { clearance: true, packaging_price: 25, shipping_class: "velke", detail_images: [" https://img.test/x.jpg "] }),
    cleanup: deleteProduct,
  },
  {
    area: "workbench",
    name: "příznaky výrobku: neplatné tělo (→ Medusa)",
    fixture: productFixture,
    action: ({ api, fx }) => api("POST", `/admin/workbench/products/${fx.product.id}/flags`, { shipping_class: "obri" }),
    errorAlarms: true,
    cleanup: deleteProduct,
  },
  // ── sklad ──────────────────────────────────────────────────────────────────
  {
    area: "inventory",
    name: "naskladnit (stocked_quantity na místě)",
    fixture: productFixture,
    action: ({ api, fx }) =>
      api("POST", `/admin/inventory-items/${fx.inventoryItemId}/location-levels/${fx.b.location}`, { stocked_quantity: 7 }),
    cleanup: deleteProduct,
  },
]

// ── kolekce, kategorie, nastavení ────────────────────────────────────────────────
scenarios.push(
  {
    area: "taxonomy",
    name: "kolekce: název + pořadí v menu (metadata)",
    fixture: async ({ api, prefix }) => ({ c: ok(await api("POST", "/admin/collections", { title: `${prefix} Kolekce`, handle: `${prefix}-kolekce`, metadata: { image: "x.jpg" } }), "col").collection }),
    action: ({ api, fx, prefix }) => api("POST", `/admin/collections/${fx.c.id}`, { title: `${prefix} Kolekce 2`, metadata: { image: "x.jpg", nav_order: 3 } }),
    cleanup: ({ api, fx }) => api("DELETE", `/admin/collections/${fx.c.id}`),
  },
  {
    area: "taxonomy",
    name: "kategorie: název, aktivní, metadata",
    fixture: async ({ api, prefix }) => ({ c: ok(await api("POST", "/admin/product-categories", { name: `${prefix} Kat`, handle: `${prefix}-kat`, is_active: false }), "cat").product_category }),
    action: ({ api, fx, prefix }) => api("POST", `/admin/product-categories/${fx.c.id}`, { name: `${prefix} Kat 2`, is_active: true, metadata: { nav_order: 1 } }),
    cleanup: ({ api, fx }) => api("DELETE", `/admin/product-categories/${fx.c.id}`),
  },
  {
    area: "settings",
    name: "nastavení: dobírka + doběrečné (Doprava a platba)",
    fixture: async ({ api }) => {
      // Výchozí stav stejný pro obě strany (nastavení je jedno na obchod).
      ok(await api("POST", "/admin/merchant-settings", { dobirka_enabled: true, dobirka_fee_czk: 39 }), "settings")
      return { s: ok(await api("GET", "/admin/merchant-settings"), "settings").settings }
    },
    action: ({ api, fx }) => api("POST", "/admin/merchant-settings", { dobirka_enabled: !fx.s.dobirka_enabled, dobirka_fee_czk: 45 }),
    cleanup: ({ api, fx }) => api("POST", "/admin/merchant-settings", { dobirka_enabled: fx.s.dobirka_enabled, dobirka_fee_czk: fx.s.dobirka_fee_czk }),
  },
  {
    area: "settings",
    name: "nastavení: dovolená + oznámení + texty e-mailů",
    fixture: async ({ api }) => ({ s: ok(await api("GET", "/admin/merchant-settings"), "settings").settings }),
    action: ({ api }) =>
      api("POST", "/admin/merchant-settings", {
        vacation_enabled: true,
        vacation_until: "2027-01-10",
        vacation_message: "Dovolená",
        announcement_enabled: true,
        announcement_text: "Pozor",
        announcement_link: "",
        email_texts: { "order-placed": { intro: "Děkujeme", outro: "" }, "nic-tu": { a: " " } },
      }),
    cleanup: ({ api, fx }) =>
      api("POST", "/admin/merchant-settings", {
        vacation_enabled: fx.s.vacation_enabled,
        vacation_until: fx.s.vacation_until,
        vacation_message: fx.s.vacation_message,
        announcement_enabled: fx.s.announcement_enabled,
        announcement_text: fx.s.announcement_text,
        announcement_link: fx.s.announcement_link,
        email_texts: Object.fromEntries(Object.keys({ ...(fx.s.email_texts ?? {}), "order-placed": 1 }).map((k) => [k, fx.s.email_texts?.[k] ?? {}])),
      }),
  },
  {
    area: "settings",
    name: "nastavení: neplatná hodnota (→ Medusa)",
    action: ({ api }) => api("POST", "/admin/merchant-settings", { dobirka_fee_czk: 99999 }),
    errorAlarms: true,
    cut: true,
  },
)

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

/** Recenze od zákazníka (přímo do tabulky modulu — Store API chce nákup). */
async function reviewFixture(a, status = "schváleno") {
  const fx = await productFixture(a)
  const c = ok(await a.api("POST", "/admin/customers", { email: `${a.prefix}@zakaznik.test`, first_name: "Jana", metadata: { locale: "cs" } }), "customer").customer
  const id = `rev_${ulid()}`
  await a.db.query(
    `insert into review (id, title, content, rating, first_name, last_name, status, product_id, customer_id) values ($1, 'Krásný', 'Text', 5, 'Jana', 'N.', $2, $3, $4)`,
    [id, status, fx.product.id, c.id],
  )
  return { ...fx, customer: c, review: id }
}

scenarios.push(
  {
    area: "inventory",
    name: "Sklad: doplnit kusy (+3)",
    fixture: productFixture,
    action: ({ api, fx }) => api("POST", "/admin/workbench/inventory/add-stock", { inventory_item_id: fx.inventoryItemId, quantity: 3 }),
    cleanup: deleteProduct,
  },
  {
    area: "inventory",
    name: "Sklad: odebrat kusy pod nulu (−2)",
    fixture: productFixture,
    action: ({ api, fx }) => api("POST", "/admin/workbench/inventory/add-stock", { inventory_item_id: fx.inventoryItemId, quantity: -2 }),
    cleanup: deleteProduct,
  },
  {
    area: "reviews",
    name: "recenze: schválit",
    fixture: (a) => reviewFixture(a, "čeká na schválení"),
    action: ({ api, fx }) => api("POST", "/admin/reviews/status", { ids: [fx.review], status: "schváleno" }),
    cleanup: async (a) => {
      await a.db.query("delete from review where id = $1", [a.fx.review])
      await a.api("DELETE", `/admin/customers/${a.fx.customer.id}`)
      await deleteProduct(a)
    },
  },
  {
    area: "reviews",
    name: "recenze: skrýt s důvodem (e-mail autorovi)",
    fixture: (a) => reviewFixture(a, "schváleno"),
    action: ({ api, fx }) => api("POST", "/admin/reviews/status", { ids: [fx.review], status: "archivováno", reason: "  Nevhodný obsah " }),
    scrub: [/:\d{13}/g],
    cleanup: async (a) => {
      await a.db.query("delete from review where id = $1", [a.fx.review])
      await a.api("DELETE", `/admin/customers/${a.fx.customer.id}`)
      await deleteProduct(a)
    },
  },
)

async function customerFixture({ api, prefix }) {
  const c = ok(await api("POST", "/admin/customers", { email: `${prefix}@zakaznik.test`, first_name: "Petr", last_name: "Novák", metadata: { locale: "cs", zdroj: "admin" } }), "customer").customer
  ok(await api("POST", `/admin/customers/${c.id}/addresses`, { first_name: "Petr", last_name: "Novák", address_1: "Hlavní 1", city: "Brno", postal_code: "60200", country_code: "cz" }), "address")
  return { c }
}

scenarios.push(
  {
    area: "customers",
    name: "zákazník: upravit jméno, telefon, metadata",
    fixture: customerFixture,
    action: ({ api, fx }) => api("POST", `/admin/customers/${fx.c.id}`, { first_name: "Pavel", phone: "+420 777 000 111", metadata: { zdroj: "telefon", vip: true } }),
    cleanup: ({ api, fx }) => api("DELETE", `/admin/customers/${fx.c.id}`),
  },
  {
    area: "customers",
    name: "zákazník: smazat (host s adresou)",
    fixture: customerFixture,
    action: ({ api, fx }) => api("DELETE", `/admin/customers/${fx.c.id}`),
  },
)

const promoBody = (prefix, extra = {}) => ({
  code: `${prefix.toUpperCase()}SLEVA`,
  type: "standard",
  status: "active",
  is_automatic: false,
  application_method: { type: "percentage", target_type: "order", allocation: "across", value: 10 },
  rules: [],
  ...extra,
})

scenarios.push(
  {
    area: "promotions",
    name: "slevový kód: založit (10 % na objednávku)",
    action: ({ api, prefix }) => api("POST", "/admin/promotions", promoBody(prefix)),
    cleanup: async ({ api, prefix }) => {
      const r = await api("GET", `/admin/promotions?code=${prefix.toUpperCase()}SLEVA&fields=id`)
      for (const p of r.body.promotions ?? []) await api("DELETE", `/admin/promotions/${p.id}`)
    },
  },
  {
    area: "promotions",
    name: "slevový kód: vypnout (status)",
    fixture: async ({ api, prefix }) => ({ p: ok(await api("POST", "/admin/promotions", promoBody(prefix)), "promo").promotion }),
    action: ({ api, fx }) => api("POST", `/admin/promotions/${fx.p.id}`, { status: "inactive" }),
    cleanup: ({ api, fx }) => api("DELETE", `/admin/promotions/${fx.p.id}`),
  },
  {
    area: "promotions",
    name: "slevový kód: smazat",
    fixture: async ({ api, prefix }) => ({ p: ok(await api("POST", "/admin/promotions", promoBody(prefix)), "promo").promotion }),
    action: ({ api, fx }) => api("DELETE", `/admin/promotions/${fx.p.id}`),
  },
)

// ── ceníky a slevy u výrobku ─────────────────────────────────────────────────────
const priceListBody = (prefix, fx, extra = {}) => ({
  title: `${prefix} Akce`,
  description: "Zimní akce",
  status: "active",
  type: "sale",
  starts_at: null,
  ends_at: null,
  prices: [
    { variant_id: fx.variant.id, currency_code: "czk", amount: 399 },
    { variant_id: fx.variant.id, currency_code: "eur", amount: 16 },
  ],
  ...extra,
})

scenarios.push(
  {
    area: "prices",
    name: "ceník: založit s cenami varianty",
    fixture: productFixture,
    action: ({ api, fx, prefix }) => api("POST", "/admin/price-lists", priceListBody(prefix, fx)),
    cleanup: async (a) => {
      const r = await a.api("GET", `/admin/price-lists?q=${a.prefix}&fields=id`)
      for (const p of r.body.price_lists ?? []) await a.api("DELETE", `/admin/price-lists/${p.id}`)
      await deleteProduct(a)
    },
  },
  {
    area: "prices",
    name: "ceník: vypnout (status) a přejmenovat",
    fixture: async (a) => {
      const fx = await productFixture(a)
      return { ...fx, pl: ok(await a.api("POST", "/admin/price-lists", priceListBody(a.prefix, fx)), "pl").price_list }
    },
    action: ({ api, fx, prefix }) => api("POST", `/admin/price-lists/${fx.pl.id}`, { status: "draft", title: `${prefix} Akce 2` }),
    cleanup: async (a) => {
      await a.api("DELETE", `/admin/price-lists/${a.fx.pl.id}`)
      await deleteProduct(a)
    },
  },
  {
    area: "prices",
    name: "ceník: smazat",
    fixture: async (a) => {
      const fx = await productFixture(a)
      return { ...fx, pl: ok(await a.api("POST", "/admin/price-lists", priceListBody(a.prefix, fx)), "pl").price_list }
    },
    action: ({ api, fx }) => api("DELETE", `/admin/price-lists/${fx.pl.id}`),
    cleanup: deleteProduct,
  },
  {
    area: "prices",
    name: "sleva u výrobku: zapnout 20 %",
    fixture: productFixture,
    action: ({ api, fx }) => api("POST", `/admin/workbench/products/${fx.product.id}/sale`, { percent: 20, starts_at: null, ends_at: null, enabled: true }),
    cleanup: async (a) => {
      await a.api("DELETE", `/admin/workbench/products/${a.fx.product.id}/sale`)
      await deleteProduct(a)
    },
  },
)

async function saleFixture(a) {
  const fx = await productFixture(a)
  ok(await a.api("POST", `/admin/workbench/products/${fx.product.id}/sale`, { percent: 20, enabled: true }), "sale")
  return fx
}
scenarios.push(
  {
    area: "prices",
    name: "sleva u výrobku: změna ceny varianty ji přepočte",
    fixture: saleFixture,
    action: ({ api, fx }) => api("POST", `/admin/products/${fx.product.id}/variants/${fx.variant.id}`, { prices: [{ currency_code: "czk", amount: 600 }, { currency_code: "eur", amount: 24 }] }),
    cleanup: async (a) => {
      await a.api("DELETE", `/admin/workbench/products/${a.fx.product.id}/sale`)
      await deleteProduct(a)
    },
  },
  {
    area: "prices",
    name: "sleva u výrobku: zrušit",
    fixture: saleFixture,
    action: ({ api, fx }) => api("DELETE", `/admin/workbench/products/${fx.product.id}/sale`),
    cleanup: deleteProduct,
  },
  {
    area: "prices",
    name: "smazat výrobek se slevou (sleva odebrána)",
    fixture: saleFixture,
    action: ({ api, fx }) => api("DELETE", `/admin/products/${fx.product.id}`),
  },
)

// ── objednávky: fáze v Denní práci ───────────────────────────────────────────────
const V1 = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"
let ordersLib
async function orderFixture({ prefix }, { shipping = "so_01M915GZ3KPC0N2T89EE11HAMC", provider = "pp_osobni-odber_pickup" } = {}) {
  process.env.MEDUSA_URL ??= "http://localhost:9316"
  ordersLib ??= await import("./orders-fixtures.mjs")
  const admin = await ordersLib.adminToken()
  const store = ordersLib.client(await ordersLib.publishableKey(admin))
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  const id = await ordersLib.placeOrder(store, { email: `${prefix}@objednavka.test`, region, lines: [{ variant_id: V1, quantity: 1 }], shipping, provider })
  return { order: id }
}
const CP_ADDRESS = { shipping: "so_01M915GZ8672EBHA5Y5CPZ6EE8", provider: "pp_dobirka_ceska-posta" }

scenarios.push(
  {
    area: "orders",
    name: "Denní práce: Připravujeme (working, osobní odběr)",
    fixture: (a) => orderFixture(a),
    fixtureSettle: 6000,
    // Číslo objednávky (display_id) jde ze sekvence — u druhé strany o jedno víc.
    scrub: [/#[0-9]+/g],
    ignoreKeys: ["display_id"],
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "working" }),
  },
  {
    area: "orders",
    name: "Denní práce: K odeslání (shipping, Česká pošta)",
    fixture: (a) => orderFixture(a, CP_ADDRESS),
    fixtureSettle: 6000,
    // Číslo objednávky (display_id) jde ze sekvence — u druhé strany o jedno víc.
    scrub: [/#[0-9]+/g],
    ignoreKeys: ["display_id"],
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "shipping" }),
  },
  {
    area: "orders",
    name: "Denní práce: problém s platbou",
    fixture: (a) => orderFixture(a, CP_ADDRESS),
    fixtureSettle: 6000,
    // Číslo objednávky (display_id) jde ze sekvence — u druhé strany o jedno víc.
    scrub: [/#[0-9]+/g],
    ignoreKeys: ["display_id"],
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "payment_problem", attention_reason: "Nezaplaceno" }),
  },
  {
    area: "orders",
    name: "Denní práce: nepovolený přechod (→ Medusa)",
    fixture: (a) => orderFixture(a, CP_ADDRESS),
    fixtureSettle: 6000,
    // Číslo objednávky (display_id) jde ze sekvence — u druhé strany o jedno víc.
    scrub: [/#[0-9]+/g],
    ignoreKeys: ["display_id"],
    action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "shipped" }),
    errorAlarms: true,
  },
)

scenarios.push({
  area: "emails",
  name: "e-mail: poslat znovu nezdařený",
  fixture: async ({ db, prefix }) => {
    const id = `noti_${ulid()}`
    await db.query(
      `insert into notification (id, "to", channel, template, data, trigger_type, idempotency_key, provider_id, status, created_at, updated_at)
       values ($1, $2, 'email', 'order-preparing', $3, 'order-preparing', $4, 'resend', 'failure', now(), now())`,
      [id, `${prefix}@zakaznik.test`, JSON.stringify({ customerName: "Jana", orderNumber: "#1", orderLink: "https://obchod.test/x" }), `working:${prefix}`],
    )
    return { n: id }
  },
  action: ({ api, fx }) => api("POST", `/admin/notifications/${fx.n}/retry`),
})

// ── objednávky: nativní akce ─────────────────────────────────────────────────────
async function paidOrderFixture(a, opts) {
  const fx = await orderFixture(a, opts)
  const o = ok(await a.api("GET", `/admin/orders/${fx.order}?fields=id,*items,*payment_collections.payments`), "order").order
  return { ...fx, payment: o.payment_collections[0]?.payments[0]?.id, items: o.items }
}
scenarios.push(
  {
    area: "orders",
    name: "zachytit platbu (platba při odběru)",
    // E-mail s fakturou (`invoice:7001`) pošlou obě strany — starý klíč odklidí
    // `admin-write-check.mjs` před každým přípravkem (mock iDokladu má jedno `Id`).
    fixture: (a) => paidOrderFixture(a),
    fixtureSettle: 6000,
    scrub: [/#[0-9]+/g, /[0-9]{1,2}:[0-9]{2}/g],
    ignoreTables: [/^order$/],
    // faktura iDoklad nese číslo objednávky (u druhé strany o jedno víc), e-mail s fakturou
    // celou objednávku i s otiskem PDF potvrzení (v PDF je číslo objednávky)
    ignoreKeys: ["display_id", "OrderNumber", "VariableSymbol", "confirmation_pdf_sha256"],
    action: ({ api, fx }) => api("POST", `/admin/payments/${fx.payment}/capture`, {}),
    // Zachycení vydá payment.captured (faktura iDoklad, „Platba přijata“ po 5 min,
    // poukazy, věrnostní kód, kurz) — v Rustu (`admin/write/payments.rs`).
  },
  {
    area: "orders",
    name: "zachytit část platby (amount) + pole v odpovědi",
    fixture: (a) => paidOrderFixture(a),
    fixtureSettle: 6000,
    scrub: [/#[0-9]+/g, /[0-9]{1,2}:[0-9]{2}/g],
    ignoreTables: [/^order$/],
    // faktura iDoklad nese číslo objednávky (u druhé strany o jedno víc), e-mail s fakturou
    // celou objednávku i s otiskem PDF potvrzení (v PDF je číslo objednávky)
    ignoreKeys: ["display_id", "OrderNumber", "VariableSymbol", "confirmation_pdf_sha256"],
    action: ({ api, fx }) => api("POST", `/admin/payments/${fx.payment}/capture?fields=id,amount,captured_at,*captures`, { amount: 100 }),
  },
  {
    area: "orders",
    name: "zachytit platbu: nulová částka (chyba)",
    fixture: (a) => paidOrderFixture(a),
    fixtureSettle: 6000,
    scrub: [/#[0-9]+/g, /[0-9]{1,2}:[0-9]{2}/g],
    ignoreTables: [/^order$/],
    // faktura iDoklad nese číslo objednávky (u druhé strany o jedno víc), e-mail s fakturou
    // celou objednávku i s otiskem PDF potvrzení (v PDF je číslo objednávky)
    ignoreKeys: ["display_id", "OrderNumber", "VariableSymbol", "confirmation_pdf_sha256"],
    action: ({ api, fx }) => api("POST", `/admin/payments/${fx.payment}/capture`, { amount: 0 }),
    // validátor (kladná částka) a jeho hláška → Medusa
    errorAlarms: true,
    cut: true,
  },
  {
    area: "orders",
    name: "Objednávka zaplacena (osobní odběr, pickup-paid)",
    fixture: (a) => paidOrderFixture(a),
    fixtureSettle: 6000,
    scrub: [/#[0-9]+/g, /[0-9]{1,2}:[0-9]{2}/g],
    ignoreTables: [/^order$/],
    // faktura iDoklad nese číslo objednávky (u druhé strany o jedno víc), e-mail s fakturou
    // celou objednávku i s otiskem PDF potvrzení (v PDF je číslo objednávky)
    ignoreKeys: ["display_id", "OrderNumber", "VariableSymbol", "confirmation_pdf_sha256"],
    action: ({ api, fx }) => api("POST", `/admin/merchant-orders/${fx.order}/pickup-paid`),
  },
  {
    area: "orders",
    name: "dobírka zaplacena (dobirka-paid)",
    fixture: (a) => paidOrderFixture(a, CP_ADDRESS),
    fixtureSettle: 6000,
    scrub: [/#[0-9]+/g, /[0-9]{1,2}:[0-9]{2}/g],
    ignoreTables: [/^order$/],
    // faktura iDoklad nese číslo objednávky (u druhé strany o jedno víc), e-mail s fakturou
    // celou objednávku i s otiskem PDF potvrzení (v PDF je číslo objednávky)
    ignoreKeys: ["display_id", "OrderNumber", "VariableSymbol", "confirmation_pdf_sha256"],
    action: ({ api, fx }) => api("POST", `/admin/merchant-orders/${fx.order}/dobirka-paid`),
  },
  {
    area: "orders",
    name: "dobírka zaplacena u osobního odběru (odmítnuto)",
    fixture: (a) => paidOrderFixture(a),
    fixtureSettle: 6000,
    scrub: [/#[0-9]+/g, /[0-9]{1,2}:[0-9]{2}/g],
    ignoreTables: [/^order$/],
    // faktura iDoklad nese číslo objednávky (u druhé strany o jedno víc), e-mail s fakturou
    // celou objednávku i s otiskem PDF potvrzení (v PDF je číslo objednávky)
    ignoreKeys: ["display_id", "OrderNumber", "VariableSymbol", "confirmation_pdf_sha256"],
    action: ({ api, fx }) => api("POST", `/admin/merchant-orders/${fx.order}/dobirka-paid`),
  },
  {
    area: "orders",
    name: "vrátit peníze (refund 50 s poznámkou, dobropisová řádka = nová verze objednávky)",
    fixture: async (a) => {
      const fx = await paidOrderFixture(a)
      ok(await a.api("POST", `/admin/payments/${fx.payment}/capture`, {}), "capture")
      return fx
    },
    fixtureSettle: 6000,
    scrub: [/#[0-9]+/g],
    // `ordering` akce změny jde ze sekvence (druhá strana o jedno víc)
    ignoreKeys: ["display_id", "ordering"],
    action: ({ api, fx }) => api("POST", `/admin/payments/${fx.payment}/refund`, { amount: 50, note: "sleva" }),
  },
)

scenarios.push(
  {
    area: "settings",
    name: "právní údaje: změnit (razítko změny, obnova obchodu)",
    fixture: async ({ api }) => {
      ok(await api("POST", "/admin/merchant-settings", { legal_facts: { "seller.phone": "+420 111 222 333", "voucher.validity": "12 měsíců", "bank.account": "123/0100" } }), "legal")
      return { s: ok(await api("GET", "/admin/merchant-settings"), "settings").settings }
    },
    action: ({ api }) => api("POST", "/admin/merchant-settings", { legal_facts: { "seller.phone": "  +420 777 888 999 ", "voucher.validity": "24 měsíců od nákupu", "bank.account": "" } }),
    ignoreKeys: ["legal_facts_updated_at"],
  },
  {
    area: "settings",
    name: "právní údaje: neplatný e-mail (→ Medusa)",
    action: ({ api }) => api("POST", "/admin/merchant-settings", { legal_facts: { "seller.email": "neni-email" } }),
    errorAlarms: true,
    cut: true,
  },
)

scenarios.push({
  area: "orders",
  name: "Denní práce: stornovat fázi (cancelled)",
  fixture: (a) => orderFixture(a, CP_ADDRESS),
  fixtureSettle: 6000,
  scrub: [/#[0-9]+/g],
  ignoreKeys: ["display_id"],
  action: ({ api, fx }) => api("PATCH", `/admin/merchant-orders/${fx.order}`, { stage: "cancelled", internal_note: "Zákazník si to rozmyslel" }),
})

scenarios.push({
  area: "inquiries",
  name: "poptávka zakázky: označit Odpovězeno",
  fixture: async ({ db, prefix }) => {
    const id = `noti_${ulid()}`
    const inquiry = { name: "Jana", email: `${prefix}@poptavka.test`, phone: null, description: "Velká mísa", dimensions: "30 cm", motif: null, deadline: null, product_title: "Mísa", product_handle: "misa", photo_urls: [], photos_failed: 0, received_at: new Date().toISOString() }
    await db.query(
      `insert into notification (id, "to", channel, template, data, trigger_type, idempotency_key, status, created_at, updated_at)
       values ($1, '', 'feed', 'admin-ui', $2, 'commission-inquiry', $3, 'success', now(), now())`,
      [id, JSON.stringify({ title: "Nová poptávka", description: "x", inquiry }), `mn:inquiry:${prefix}`],
    )
    return { n: id }
  },
  action: ({ api, fx }) => api("POST", `/admin/commission-inquiries/${fx.n}/status`, { status: "answered" }),
  ignoreKeys: ["received_at"],
})

// Akce s objednávkou (díl „vyřízení objednávek“): `admin-write-scenarios-fulfil.mjs`.
import { fulfilScenarios } from "./admin-write-scenarios-fulfil.mjs"
scenarios.push(...fulfilScenarios)

// Peníze reklamací a zrušení (díl „claims“): `admin-write-scenarios-claims.mjs`.
import { claimsScenarios } from "./admin-write-scenarios-claims.mjs"
scenarios.push(...claimsScenarios)

// Nativní vratky, reklamace a výměny Medusy (díl „returns“).
import { returnScenarios } from "./admin-write-scenarios-returns.mjs"
scenarios.push(...returnScenarios)
import { nativeClaimScenarios } from "./admin-write-scenarios-native-claims.mjs"
scenarios.push(...nativeClaimScenarios)
import { mtoScenarios } from "./admin-write-scenarios-mto.mjs"
scenarios.push(...mtoScenarios)
// Poslední zápisy adminu bez Medusy (`rs/feat-admin`).
import { featScenarios } from "./admin-write-scenarios-featadmin.mjs"
scenarios.push(...featScenarios)
