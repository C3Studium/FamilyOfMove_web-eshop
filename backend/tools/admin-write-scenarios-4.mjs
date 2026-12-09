// Scénáře admin dílu 4 pro `admin-write-check.mjs` (zbytek adminu: soubory, dokumenty,
// moduly projektu…). Tvar jako `admin-write-scenarios.mjs`.

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

// 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")
const ULID_ANY = /[0-9A-HJKMNP-TV-Z]{26}/g

const form = (entries) => {
  const f = new FormData()
  for (const [field, name, type, bytes] of entries) f.append(field, new Blob([bytes], { type }), name)
  return f
}

const dropDocs = async ({ db, prefix }) => {
  await db.query("delete from site_document where key like $1", [`${prefix.toLowerCase()}%`])
}

/** Výrobek se dvěma variantami (možnost Velikost: Malý, Velký) — přes Medusu. */
async function twoVariantProduct({ api, prefix }) {
  const stores = ok(await api("GET", "/admin/stores?fields=id,default_sales_channel_id"), "stores").stores
  const profiles = ok(await api("GET", "/admin/shipping-profiles?limit=100"), "profiles").shipping_profiles
  const body = {
    title: `${prefix} Miska`,
    handle: `${prefix.toLowerCase()}-miska`,
    status: "draft",
    shipping_profile_id: (profiles.find((p) => p.type === "default") ?? profiles[0]).id,
    sales_channels: [{ id: stores[0].default_sales_channel_id }],
    options: [{ title: "Velikost", values: ["Malá", "Velká"] }],
    variants: [
      { title: "Malá", sku: `${prefix}-M`, manage_inventory: true, allow_backorder: true, options: { Velikost: "Malá" }, prices: [{ currency_code: "czk", amount: 300 }, { currency_code: "eur", amount: 12 }] },
      { title: "Velká", sku: `${prefix}-V`, manage_inventory: true, allow_backorder: true, options: { Velikost: "Velká" }, prices: [{ currency_code: "czk", amount: 500 }] },
    ],
  }
  const product = ok(await api("POST", "/admin/products?fields=*variants,*options,*options.values", body), "product").product
  const option = product.options[0]
  return { product, option, small: product.variants.find((v) => v.title === "Malá"), big: product.variants.find((v) => v.title === "Velká") }
}

const dropProduct = async ({ api, fx }) => {
  if (fx?.product?.id) await api("DELETE", `/admin/products/${fx.product.id}`)
}

export const scenarios4 = [
  // ── varianty a hodnoty možností (editor variant) ───────────────────────────
  {
    area: "variants",
    name: "hodnota možnosti: přidat (options/batch)",
    // Řádky hodnot / variant se čtou bez ORDER BY (fyzické pořadí) — v celém běhu po stovkách
    // scénářů je u dvojčat jiné i v Meduse; srovná se obsah.
    sortArrays: ["values"],
    fixture: twoVariantProduct,
    action: ({ api, fx }) => api("POST", `/admin/products/${fx.product.id}/options/batch`, { update: [{ product_option_id: fx.option.id, add: [{ value: " Střední " }] }] }),
    cleanup: dropProduct,
  },
  {
    area: "variants",
    name: "založit variantu s novou hodnotou (cena, fotky, prodej bez skladu)",
    // Řádky hodnot / variant se čtou bez ORDER BY (fyzické pořadí) — v celém běhu po stovkách
    // scénářů je u dvojčat jiné i v Meduse; srovná se obsah.
    sortArrays: ["values"],
    fixture: async (a) => {
      const fx = await twoVariantProduct(a)
      ok(await a.api("POST", `/admin/products/${fx.product.id}/options/batch`, { update: [{ product_option_id: fx.option.id, add: [{ value: "Obří" }] }] }), "value")
      return fx
    },
    action: ({ api, fx, prefix }) =>
      api("POST", `/admin/products/${fx.product.id}/variants`, {
        title: "Obří",
        options: { Velikost: "Obří" },
        prices: [{ currency_code: "czk", amount: 900 }, { currency_code: "eur", amount: 36 }],
        metadata: { images: [`https://img.test/${prefix}/obri.jpg`] },
        allow_backorder: true,
      }),
    cleanup: dropProduct,
  },
  {
    area: "variants",
    name: "smazat variantu a uklidit nepoužitou hodnotu",
    fixture: async (a) => {
      const fx = await twoVariantProduct(a)
      // Úrovně skladu obou variant odlišit (jinak je srovnání po zahození id nerozliší).
      const inv = ok(await a.api("GET", `/admin/products/${fx.product.id}/variants/${fx.big.id}?fields=id,*inventory_items`), "inv").variant
      const iid = inv.inventory_items[0].inventory_item_id
      const item = ok(await a.api("GET", `/admin/inventory-items/${iid}?fields=id,*location_levels`), "item").inventory_item
      const loc = item.location_levels[0]?.location_id
      if (loc) ok(await a.api("POST", `/admin/inventory-items/${iid}/location-levels/${loc}`, { stocked_quantity: 7 }), "level")
      return fx
    },
    action: async ({ api, fx }) => {
      const valueId = fx.option.values.find((v) => v.value === "Velká").id
      return [
        await api("DELETE", `/admin/products/${fx.product.id}/variants/${fx.big.id}`),
        await api("POST", `/admin/products/${fx.product.id}/options/batch`, { update: [{ product_option_id: fx.option.id, remove: [valueId] }] }),
      ]
    },
    cleanup: dropProduct,
  },
  {
    area: "variants",
    name: "vypnout správu skladu u varianty (manage_inventory: false)",
    fixture: twoVariantProduct,
    action: ({ api, fx }) => api("POST", `/admin/products/${fx.product.id}/variants/${fx.small.id}`, { manage_inventory: false }),
    cleanup: dropProduct,
  },
  {
    area: "variants",
    name: "vypnout správu skladu hromadně (variants/batch)",
    // Řádky hodnot / variant se čtou bez ORDER BY (fyzické pořadí) — v celém běhu po stovkách
    // scénářů je u dvojčat jiné i v Meduse; srovná se obsah.
    sortArrays: ["updated"],
    fixture: twoVariantProduct,
    action: ({ api, fx }) =>
      api("POST", `/admin/products/${fx.product.id}/variants/batch`, {
        update: [{ id: fx.small.id, manage_inventory: false }, { id: fx.big.id, manage_inventory: false, allow_backorder: false }],
      }),
    cleanup: dropProduct,
  },
  {
    area: "variants",
    name: "varianta s hodnotou, kterou výrobek nemá (→ Medusa)",
    fixture: twoVariantProduct,
    action: ({ api, fx }) => api("POST", `/admin/products/${fx.product.id}/variants`, { title: "X", options: { Velikost: "Neznámá" }, prices: [] }),
    errorAlarms: true,
    cleanup: dropProduct,
  },

  // ── Sklad: naskladnění dávkou a vrácení ─────────────────────────────────────
  {
    area: "stock",
    name: "naskladnit dávkou (sloučí stejné položky), zopakovat, vrátit",
    fixture: async (a) => {
      const fx = await twoVariantProduct(a)
      const items = []
      for (const v of [fx.small, fx.big]) {
        const inv = ok(await a.api("GET", `/admin/products/${fx.product.id}/variants/${v.id}?fields=id,*inventory_items`), "inv").variant
        items.push(inv.inventory_items[0].inventory_item_id)
      }
      return { ...fx, items }
    },
    action: async ({ api, fx, prefix }) => {
      const body = { request_id: `${prefix}-davka`, items: [{ inventory_item_id: fx.items[0], quantity: 3 }, { inventory_item_id: fx.items[1], quantity: 5 }, { inventory_item_id: fx.items[0], quantity: 2 }] }
      return [
        await api("POST", "/admin/workbench/inventory/add-stock-batch", body),
        await api("POST", "/admin/workbench/inventory/add-stock-batch", body),
        await api("POST", "/admin/workbench/inventory/add-stock-batch", { ...body, items: [{ inventory_item_id: fx.items[0], quantity: 1 }] }),
        await api("POST", "/admin/workbench/inventory/add-stock-batch/undo", { request_id: `${prefix}-davka` }),
        await api("POST", "/admin/workbench/inventory/add-stock-batch/undo", { request_id: `${prefix}-davka` }),
        await api("POST", "/admin/workbench/inventory/add-stock-batch/undo", { request_id: `${prefix}-neni` }),
        await api("POST", "/admin/workbench/inventory/add-stock-batch", { request_id: "kratke", items: [] }),
      ]
    },
    // Chybové odpovědi (409, 404, 400) zapíše deník a pošle alarm; stejný alarm podruhé
    // (strana B) se sloučí s prvním — zvonek se nesrovnává, deník ano.
    ignoreTables: ["notification"],
    cleanup: dropProduct,
  },
  // ── poukazy: meze vlastní částky ───────────────────────────────────────────
  {
    area: "vouchers",
    name: "meze poukazu s vlastní částkou (metadata se sloučí)",
    fixture: async ({ api, prefix }) => {
      const r = await api("GET", "/admin/gift-vouchers/limits")
      return { before: r.body.limits, product: r.body.product }
    },
    action: async ({ api }) => [
      await api("POST", "/admin/gift-vouchers/limits", { min: 300, max: 5000, step: 50 }),
      await api("GET", "/admin/gift-vouchers/limits"),
    ],
    cleanup: async ({ api, fx }) => {
      if (fx?.product && fx.before) await api("POST", "/admin/gift-vouchers/limits", { min: fx.before.min, max: fx.before.max, step: fx.before.step })
    },
  },
  {
    area: "vouchers",
    name: "meze poukazu: horní pod dolní (→ Medusa, chyba validace)",
    action: ({ api }) => api("POST", "/admin/gift-vouchers/limits", { min: 500, max: 400, step: 50 }),
    errorAlarms: true,
    cut: true,
  },
  // ── zakázky: poznámky výroby ───────────────────────────────────────────────
  {
    area: "made-to-order",
    name: "poznámka výroby: ukázat zákazníkovi, smazat",
    fixture: async ({ api, db, prefix }) => {
      const po = (await db.query("select order_id from production_order where deleted_at is null order by created_at limit 1")).rows[0]
      const n = ok(await api("POST", `/admin/made-to-order/orders/${po.order_id}/notes`, { text: `${prefix} glazura zaschla`, visible_to_customer: false }), "note").note
      return { note: n.id }
    },
    action: async ({ api, fx }) => [
      await api("PATCH", `/admin/made-to-order/notes/${fx.note}`, { visible_to_customer: true }),
      await api("PATCH", `/admin/made-to-order/notes/${fx.note}`, { visible_to_customer: true }),
      await api("PATCH", `/admin/made-to-order/notes/${fx.note}`, { visible_to_customer: "ano" }),
      await api("DELETE", `/admin/made-to-order/notes/${fx.note}`),
    ],
    ignoreTables: ["notification"],
  },
  // ── soubory ────────────────────────────────────────────────────────────────
  {
    area: "uploads",
    name: "nahrát dvě fotky (i s diakritikou v názvu)",
    action: ({ api, prefix }) =>
      api("POST", "/admin/uploads", form([
        ["files", `${prefix} Růže v zahradě.PNG`, "image/png", PNG],
        ["files", `${prefix}-b.jpg`, "image/jpeg", Buffer.from("jpeg-bytes")],
      ])),
    scrub: [ULID_ANY],
  },
  {
    area: "uploads",
    name: "soubor v jiném poli (→ Medusa)",
    action: ({ api, prefix }) => api("POST", "/admin/uploads", form([["file", `${prefix}.png`, "image/png", PNG]])),
    errorAlarms: true,
  },
  // ── dokumenty ke stažení ───────────────────────────────────────────────────
  {
    area: "dokumenty",
    name: "nový dokument s vlastním jménem",
    action: ({ api, prefix }) =>
      api("POST", "/admin/dokumenty", {
        key: `${prefix.toLowerCase()}-cenik`,
        title: "  Ceník kurzů ",
        file_url: `https://img.test/${prefix}/cenik.pdf`,
        file_name: "cenik.pdf",
        mime_type: "application/pdf",
        size: 1234,
      }),
    cleanup: dropDocs,
  },
  {
    area: "dokumenty",
    name: "neznámé pole (→ Medusa, přísný validátor)",
    action: ({ api, prefix }) => api("POST", "/admin/dokumenty", { key: `${prefix.toLowerCase()}-y`, title: "Y", file_url: "https://img.test/y.pdf", navic: 1 }),
    errorAlarms: true,
    cut: true,
    cleanup: dropDocs,
  },
  {
    area: "dokumenty",
    name: "přepsat soubor existujícího dokumentu + seznam",
    fixture: async ({ api, prefix }) => {
      ok(await api("POST", "/admin/dokumenty", { key: `${prefix.toLowerCase()}-rad`, title: "Řád", file_url: "https://img.test/a.pdf", size: 10 }), "doc")
      return {}
    },
    action: async ({ api, prefix }) => [
      await api("POST", "/admin/dokumenty", { key: `${prefix.toLowerCase()}-rad`, title: "Řád dílny", file_url: "https://img.test/b.pdf" }),
      await api("GET", "/admin/dokumenty"),
    ],
    cleanup: dropDocs,
  },
  {
    area: "dokumenty",
    name: "bez názvu → 400",
    action: ({ api, prefix }) => api("POST", "/admin/dokumenty", { key: `${prefix.toLowerCase()}-x`, file_url: "https://img.test/x.pdf" }),
  },
  {
    area: "dokumenty",
    name: "jméno s diakritikou (→ Medusa)",
    action: ({ api }) => api("POST", "/admin/dokumenty", { key: "Řád", title: "x", file_url: "https://img.test/x.pdf" }),
    errorAlarms: true,
    cut: true,
  },
]
