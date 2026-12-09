// Příběh celého obchodu — tytéž kroky pro Medusu (A), Rust (B) i Rust bez Medusy (C).
//
// Krok = { name, deliberate?, checkpoint?, run(S) → odpověď | [odpovědi] }.
// `S` je stav jedné strany (adresa backendu, tokeny, id košíků a objednávek); id, která
// krok potřebuje z předchozích odpovědí, si strana drží sama — každá má svoje.
// `deliberate` = záměrná odchylka Rustu (bezpečnostní oprava) — počítá se zvlášť.
import fs from "node:fs"
import path from "node:path"
import { ADMIN, outDir } from "./config.mjs"
import { setComgate } from "./mock.mjs"
import { sleep } from "./procs.mjs"

/** Pevné body ze seedu (stejná id v obou kopiích). */
export const loadFixtures = async (db) => {
  const q = async (sql, p = []) => (await db.query(sql, p)).rows
  const shop = JSON.parse(fs.readFileSync(path.join(outDir, "seed-shop.json"), "utf8"))
  const pk = (await q(`select token from api_key where type = 'publishable' and title = 'Webshop' and revoked_at is null limit 1`))[0].token
  const regions = Object.fromEntries((await q(`select rc.iso_2, r.id from region r join region_country rc on rc.region_id = r.id where r.deleted_at is null`)).map((r) => [r.iso_2, r.id]))
  const so = Object.fromEntries((await q(`select data->>'id' k, id from shipping_option where deleted_at is null and name not like '%Slovensko%'`)).map((r) => [r.k, r.id]))
  so["cp-address-sk"] = (await q(`select id from shipping_option where deleted_at is null and name = 'Česká pošta — na adresu (Slovensko)'`))[0]?.id
  const variant = async (handle) => (await q(`select v.id from product p join product_variant v on v.product_id = p.id and v.deleted_at is null where p.handle = $1`, [handle]))[0]?.id
  const product = async (handle) => (await q(`select id from product where handle = $1`, [handle]))[0]?.id
  const catalog = await q(`select v.id from product p join product_variant v on v.product_id = p.id and v.deleted_at is null
                            where p.handle like 'zk-vyrobek-%' and p.status = 'published' and v.manage_inventory = false order by p.handle limit 3`)
  const terms = (await q(`select id, title from course_term where deleted_at is null and status = 'published' order by starts_at`))
  const loc = (await q(`select id from stock_location where deleted_at is null and name = 'Provozovna Město'`))[0]?.id
  const saleInv = (await q(`select l.inventory_item_id from product_variant_inventory_item l where l.variant_id = $1 and l.deleted_at is null`, [await variant("full-hrnek-ve-sleve")]))[0]?.inventory_item_id
  return {
    pk, regions, so, loc, saleInv,
    v: {
      regular: await variant("ukazka-miska-zahrada"), mto: await variant("ukazka-kvetinac-na-zakazku"),
      voucherFixed: await variant("ukazka-darkovy-poukaz-1000"), sale: await variant("full-hrnek-ve-sleve"),
      cat1: catalog[0]?.id, cat2: catalog[1]?.id,
    },
    p: { sale: await product("full-hrnek-ve-sleve"), regular: await product("ukazka-miska-zahrada"), mto: await product("ukazka-kvetinac-na-zakazku") },
    terms: { evening: terms.find((t) => /Večerní/.test(t.title))?.id, family: terms.find((t) => /rodiny/.test(t.title))?.id, small: terms.find((t) => /malý/.test(t.title))?.id },
    vouchers: shop.vouchers, // [300 Kč, 5000 Kč, 1000 Kč]
  }
}

/** Stav jedné strany. `tag` dělá e-maily jedinečné mezi stranami a během. */
export const makeSide = ({ side, base, fx, run }) => {
  const S = {
    side, base, fx, run,
    email: (who) => `full-${run}-${who}@obchod.test`,
    cart: {}, order: {}, pc: {}, sess: {}, line: {},
    async call(method, p, { body, token, pk = true } = {}) {
      const h = {}
      if (body !== undefined) h["content-type"] = "application/json"
      if (pk) h["x-publishable-api-key"] = fx.pk
      if (token) h.authorization = `Bearer ${token}`
      const t0 = Date.now()
      let r
      try {
        r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120_000) })
      } catch (e) {
        return { method, path: p, status: 0, engine: "-", body: String(e?.cause?.code ?? e), ms: Date.now() - t0 }
      }
      const text = await r.text()
      let json
      try { json = JSON.parse(text) } catch { json = text.slice(0, 2000) }
      return { method, path: p, status: r.status, engine: r.headers.get("x-engine") ?? "medusa", body: json, ms: Date.now() - t0 }
    },
    admin: (method, p, body) => S.call(method, p, { body, token: S.adminToken, pk: false }),
  }
  return S
}

const ADDR = { first_name: "Jana", last_name: "Nováková", address_1: "Na Příkopě 1", city: "Praha", country_code: "cz", postal_code: "11000", phone: "+420777000111" }
const ADDR_SK = { first_name: "Ján", last_name: "Kováč", address_1: "Hlavná 2", city: "Bratislava", country_code: "sk", postal_code: "81101", phone: "+421900000111" }
const comgateData = (S, k, extra = {}) => ({
  cart_id: S.cart[k], method: "CARD_CZ_CSOB_2", email: S.cartEmail?.[k] ?? S.email("host"), first_name: "Jana", last_name: "Nováková", country_code: "cz",
  billing_city: "Praha", billing_street: "Na Příkopě 1", billing_postal_code: "11000", shipping_city: "Praha", shipping_street: "Na Příkopě 1",
  shipping_postal_code: "11000", delivery: "HOME_DELIVERY", lang: "cs", ...extra,
})
const CART_FIELDS = "fields=*items,+total,+subtotal,+shipping_total,+discount_total,*promotions,*shipping_methods,+metadata"

// ── stavební kameny (vrací krok/kroky) ─────────────────────────────────────────
const newCart = (k, { region = "cz", meta, auth } = {}) => ({
  name: `${k}: nový košík`,
  run: async (S) => {
    const r = await S.call("POST", "/store/carts", { body: { region_id: S.fx.regions[region], metadata: meta ?? { locale: region === "sk" ? "sk" : "cs", country_code: region } }, token: auth ? S[auth] : undefined })
    S.cart[k] = r.body?.cart?.id
    return r
  },
})
const add = (k, v, quantity = 1, metadata = {}, auth) => ({
  name: `${k}: přidat ${v} ×${quantity}`,
  run: (S) => S.call("POST", `/store/carts/${S.cart[k]}/line-items-custom`, { body: { variant_id: S.fx.v[v], quantity, metadata }, token: auth ? S[auth] : undefined }),
})
const details = (k, addr = ADDR, who = "host", auth) => ({
  name: `${k}: e-mail a adresa`,
  run: (S) => {
    S.cartEmail = { ...(S.cartEmail ?? {}), [k]: S.email(who) }
    return S.call("POST", `/store/carts/${S.cart[k]}`, { body: { ...(auth ? {} : { email: S.email(who) }), shipping_address: addr, billing_address: addr }, token: auth ? S[auth] : undefined })
  },
})
const ship = (k, option, data = {}, auth) => ({
  name: `${k}: doprava ${option}`,
  run: (S) => S.call("POST", `/store/carts/${S.cart[k]}/shipping-methods`, { body: { option_id: S.fx.so[option], data }, token: auth ? S[auth] : undefined }),
})
const collection = (k, auth) => ({
  name: `${k}: platební kolekce`,
  run: async (S) => {
    const r = await S.call("POST", "/store/payment-collections", { body: { cart_id: S.cart[k] }, token: auth ? S[auth] : undefined })
    S.pc[k] = r.body?.payment_collection?.id
    return r
  },
})
const session = (k, provider, data, auth) => ({
  name: `${k}: platba ${provider}`,
  run: async (S) => {
    const r = await S.call("POST", `/store/payment-collections/${S.pc[k]}/payment-sessions`, { body: { provider_id: provider, ...(data ? { data: data(S) } : {}) }, token: auth ? S[auth] : undefined })
    const ss = r.body?.payment_collection?.payment_sessions ?? []
    S.sess[k] = ss[ss.length - 1]
    return r
  },
})
const comgateSays = (k, patch) => ({
  name: `${k}: ComGate hlásí ${patch.status}${patch.price ? ` (${patch.price})` : ""}`,
  run: async (S) => ({ method: "MOCK", path: "comgate", status: setComgate(S.sess[k]?.data?.transId, patch) ? 200 : 404, engine: "mock", body: { ok: true } }),
})
const hook = (k, status = "PAID", name) => ({
  name: name ?? `${k}: oznámení ComGate ${status}`,
  run: async (S) => {
    const r = await S.call("POST", "/hooks/payment/pp_comgate_comgate", { body: { transId: S.sess[k]?.data?.transId, status }, pk: false })
    await sleep(1500) // dokončení košíku z oznámení běží i po odpovědi
    return r
  },
})
const complete = (k, auth, name) => ({
  name: name ?? `${k}: dokončit`,
  run: async (S) => {
    const r = await S.call("POST", `/store/carts/${S.cart[k]}/complete`, { token: auth ? S[auth] : undefined })
    if (r.body?.order?.id) S.order[k] = r.body.order.id
    return r
  },
})
const orderFromCart = (k) => ({
  name: `${k}: objednávka z košíku (po oznámení)`,
  run: async (S) => {
    const r = await S.call("GET", `/store/carts/${S.cart[k]}?fields=id,completed_at`)
    // id objednávky z košíku zná jen DB — vezme ho `orderOf` (níž, předaný stranou)
    S.order[k] = S.order[k] ?? (await S.orderOfCart?.(S.cart[k]))
    return { ...r, body: { completed: Boolean(r.body?.cart?.completed_at), has_order: Boolean(S.order[k]) } }
  },
})

/**
 * Id položek objednávky podle varianty (nebo názvu u servisního řádku). Ne podle řazení id:
 * položky jedné objednávky vznikají ve stejné milisekundě a náhodná část ULID by na každé
 * straně vybrala jiný řádek (Medusa doběrečné, Rust výrobek).
 */
const lineIds = (r, variantId, title) =>
  (r.body?.order?.items ?? []).filter((i) => (variantId ? i.variant_id === variantId : i.title === title)).map((i) => i.id)

// ── příběh ───────────────────────────────────────────────────────────────────────
export const story = () => [
  // Host prochází katalog
  { phase: "Host: katalog a hledání" },
  { name: "regiony", run: (S) => S.call("GET", "/store/regions") },
  { name: "kategorie", run: (S) => S.call("GET", "/store/product-categories?limit=100&fields=id,name,handle,parent_category_id,rank,metadata") },
  { name: "kolekce", run: (S) => S.call("GET", "/store/collections?limit=50") },
  { name: "výpis výrobků (ceny, sklad)", run: (S) => S.call("GET", `/store/products?limit=12&offset=0&order=-created_at&region_id=${S.fx.regions.cz}&fields=*variants.calculated_price,+variants.inventory_quantity,+metadata`) },
  { name: "detail výrobku ve slevě", run: (S) => S.call("GET", `/store/products?handle=full-hrnek-ve-sleve&region_id=${S.fx.regions.cz}&fields=*variants.calculated_price,+variants.inventory_quantity,+metadata,*categories,*collection`) },
  { name: "detail zakázkového výrobku", run: (S) => S.call("GET", `/store/products?handle=ukazka-kvetinac-na-zakazku&region_id=${S.fx.regions.cz}&fields=*variants.calculated_price,+metadata`) },
  { name: "hledání „miska“", run: (S) => S.call("GET", `/store/products?q=miska&limit=20&region_id=${S.fx.regions.cz}&fields=id,title,handle,*variants.calculated_price`) },
  { name: "stav obchodu", run: (S) => S.call("GET", "/store/shop-status") },
  { name: "texty obchodu", run: (S) => S.call("GET", "/store/texty?locale=cs") },
  { name: "právní údaje", run: (S) => S.call("GET", "/store/legal/facts") },
  { name: "historie ceny (§ 12a)", run: (S) => S.call("GET", `/store/price-history/reference?variant_id=${S.fx.v.sale}&currency_code=czk`) },
  { name: "termíny kurzů", run: (S) => S.call("GET", "/store/courses/terms") },
  { name: "profil zakázky výrobku (zakázkový / běžný)", run: async (S) => [await S.call("GET", `/store/products/${S.fx.p.mto}/production-profile`), await S.call("GET", `/store/products/${S.fx.p.regular}/production-profile`)] },
  { name: "platební metody ComGate", run: (S) => S.call("GET", "/store/comgate/methods?curr=CZK&country=CZ&lang=cs&price=93900") },
  { name: "souhlas s cookies (deník souhlasů)", run: (S) => S.call("POST", "/store/consent-log", { body: { consent_id: `full-${S.run}-cookies`, version: 1, preferences: false, analytics: false, marketing: false, decided_at: new Date().toISOString() } }) },

  // Host: košík se slevou, poukazem, balným a ComGate (zaplaceno)
  { phase: "Host: košík → ComGate zaplaceno" },
  newCart("G"),
  add("G", "sale", 1),
  add("G", "regular", 2),
  { name: "G: poukaz 300 Kč", run: (S) => S.call("POST", `/store/carts/${S.cart.G}/promotions`, { body: { promo_codes: [S.fx.vouchers[0]] } }) },
  { name: "G: košík (balné, sleva, poukaz)", run: (S) => S.call("GET", `/store/carts/${S.cart.G}?${CART_FIELDS}`) },
  details("G"),
  { name: "G: volby dopravy", run: (S) => S.call("GET", `/store/shipping-options?cart_id=${S.cart.G}`) },
  ship("G", "cp-address"),
  { name: "G: poskytovatelé plateb", run: (S) => S.call("GET", `/store/payment-providers?region_id=${S.fx.regions.cz}`) },
  collection("G"),
  session("G", "pp_comgate_comgate", (S) => comgateData(S, "G")),
  comgateSays("G", { status: "PAID" }),
  hook("G"),
  { name: "G: stav platby", run: (S) => S.call("GET", `/store/carts/${S.cart.G}/payment-status`) },
  complete("G", undefined, "G: dokončit (po oznámení)"),
  orderFromCart("G"),
  { name: "G: objednávka (host)", run: (S) => S.call("GET", `/store/orders/${S.order.G}?fields=*items,+total,*shipping_methods`) },
  { name: "G: samoobsluha (token)", run: async (S) => { const r = await S.call("GET", `/store/orders/${S.order.G}/self-service`); S.ssToken = { ...(S.ssToken ?? {}), G: r.body?.token ?? r.body?.access_token }; return r } },
  { checkpoint: "po objednávce hosta (ComGate)" },

  { phase: "Host: ComGate zrušeno, špatná částka, Zásilkovna, zahraničí" },
  newCart("X"), add("X", "cat1", 1), details("X"), ship("X", "balikovna", { id: "balikovna" }), collection("X"),
  session("X", "pp_comgate_comgate", (S) => comgateData(S, "X", { delivery: "PICKUP" })),
  comgateSays("X", { status: "CANCELLED", paymentErrorReason: "NO_FUNDS" }),
  hook("X", "CANCELLED"),
  complete("X", undefined, "X: dokončit po zrušení"),
  { name: "X: stav platby", run: (S) => S.call("GET", `/store/carts/${S.cart.X}/payment-status`) },


  newCart("Z"), add("Z", "cat2", 1), details("Z"),
  ship("Z", "packeta_pickup", { packeta_point_id: "12345", packeta_point_name: "Z-BOX Praha 1", packeta_point_address: "Jindřišská 14, Praha" }),
  collection("Z"), session("Z", "pp_comgate_comgate", (S) => comgateData(S, "Z", { delivery: "PICKUP" })),
  comgateSays("Z", { status: "PAID" }), complete("Z", undefined, "Z: dokončit (zaplaceno)"),

  newCart("I", { region: "sk" }), add("I", "regular", 1), details("I", ADDR_SK),
  { name: "I: volby dopravy SK", run: (S) => S.call("GET", `/store/shipping-options?cart_id=${S.cart.I}`) },
  { name: "I: výpočet ceny do zahraničí", run: (S) => S.call("POST", `/store/shipping-options/${S.fx.so["cp-international"]}/calculate`, { body: { cart_id: S.cart.I, data: {} } }) },
  ship("I", "cp-international"),
  collection("I"), session("I", "pp_comgate_comgate", (S) => comgateData(S, "I", { country_code: "sk", lang: "sk" })),
  comgateSays("I", { status: "PAID" }), complete("I", undefined, "I: dokončit (EUR, zaplaceno)"),
  { checkpoint: "po košících hosta (zrušeno, částka, Zásilkovna, zahraničí)" },

  // Zákazník
  { phase: "Zákazník: účet, objednávky, úprava, reklamace, odstoupení, kurz" },
  { name: "registrace (identita)", run: async (S) => { const r = await S.call("POST", "/auth/customer/emailpass/register", { body: { email: S.email("zakaznik"), password: "Heslo-123456" }, pk: false }); S.regToken = r.body?.token; return r } },
  { name: "registrace (zákazník)", run: (S) => S.call("POST", "/store/customers", { token: S.regToken, body: { email: S.email("zakaznik"), first_name: "Eva", last_name: "Zákaznická", phone: "+420777222333" } }) },
  { name: "přihlášení", run: async (S) => { const r = await S.call("POST", "/auth/customer/emailpass", { body: { email: S.email("zakaznik"), password: "Heslo-123456" }, pk: false }); S.cust = r.body?.token; return r } },
  { name: "můj účet", run: (S) => S.call("GET", "/store/customers/me", { token: S.cust }) },
  // Účet ve storefrontu: fotka (žádná) a oblíbené (žádný seznam → 404).
  { name: "účet: profilová fotka", run: (S) => S.call("GET", "/store/customers/me/photo", { token: S.cust }) },
  { name: "účet: oblíbené (bez seznamu)", run: (S) => S.call("GET", "/store/customers/me/wishlists", { token: S.cust }) },
  { name: "nová adresa", run: (S) => S.call("POST", "/store/customers/me/addresses", { token: S.cust, body: { ...ADDR, first_name: "Eva", last_name: "Zákaznická" } }) },
  // dobírka na adresu
  newCart("D", { auth: "cust" }), add("D", "regular", 1, {}, "cust"), add("D", "cat1", 1, {}, "cust"), details("D", ADDR, "zakaznik", "cust"), ship("D", "cp-address", {}, "cust"),
  { name: "D: volba dobírky", run: (S) => S.call("POST", `/store/carts/${S.cart.D}/payment-choice`, { body: { provider_id: "pp_dobirka_ceska-posta" }, token: S.cust }) },
  collection("D", "cust"), session("D", "pp_dobirka_ceska-posta", undefined, "cust"), complete("D", "cust", "D: dokončit (dobírka)"),
  // osobní odběr, platba při vyzvednutí
  newCart("P", { auth: "cust" }), add("P", "sale", 1, {}, "cust"), details("P", ADDR, "zakaznik", "cust"), ship("P", "personal-pickup", {}, "cust"),
  collection("P", "cust"), session("P", "pp_osobni-odber_pickup", undefined, "cust"), complete("P", "cust", "P: dokončit (osobní odběr)"),
  // zakázka + běžné zboží, záloha přes ComGate
  newCart("M", { auth: "cust" }), add("M", "mto", 1, { made_to_order: { specification: "Modrá glazura, průměr 30 cm" } }, "cust"), add("M", "regular", 1, {}, "cust"),
  details("M", ADDR, "zakaznik", "cust"), ship("M", "cp-address", {}, "cust"),
  { name: "M: platba zakázky (záloha)", run: async (S) => { const r = await S.call("POST", `/store/carts/${S.cart.M}/made-to-order-payment`, { token: S.cust }); S.pc.M = r.body?.payment_collection?.id ?? (await S.pcOfCart?.(S.cart.M)); return r } },
  session("M", "pp_comgate_comgate", (S) => comgateData(S, "M"), "cust"),
  comgateSays("M", { status: "PAID" }), hook("M"), orderFromCart("M"),
  { checkpoint: "po objednávkách zákazníka" },

  { name: "moje objednávky", run: (S) => S.call("GET", "/store/orders?limit=10&order=-created_at&fields=id,display_id,status,total,*items", { token: S.cust }) },
  { name: "P: detail objednávky", run: (S) => S.call("GET", `/store/orders/${S.order.P}?fields=*items,+total,*shipping_methods,*payment_collections`, { token: S.cust }) },
  { name: "D: samoobsluha (token)", run: async (S) => { const r = await S.call("GET", `/store/orders/${S.order.D}/self-service`, { token: S.cust }); S.ssToken = { ...(S.ssToken ?? {}), D: r.body?.token ?? r.body?.access_token }; return r } },
  { name: "D: položky pro úpravu", run: async (S) => { const r = await S.call("GET", `/store/orders/${S.order.D}?fields=id,*items`, { token: S.cust }); S.line.D = lineIds(r, S.fx.v.regular); S.line.Dfee = lineIds(r, null, "Doběrečné"); return r } },
  // Servisní řádek (doběrečné) upravit nejde — obě strany 400 „Položka v objednávce není.“
  { name: "D: úprava objednávky — doběrečné (odmítnuto)", run: (S) => S.call("POST", `/store/orders/${S.order.D}/edit`, { token: S.cust, body: { dry_run: true, actions: [{ type: "set_quantity", item_id: S.line.Dfee?.[0], quantity: 2 }] } }) },
  { name: "D: úprava objednávky — náhled", run: (S) => S.call("POST", `/store/orders/${S.order.D}/edit`, { token: S.cust, body: { dry_run: true, actions: [{ type: "set_quantity", item_id: S.line.D?.[0], quantity: 2 }] } }) },
  { name: "D: úprava objednávky — uložit", run: (S) => S.call("POST", `/store/orders/${S.order.D}/edit`, { token: S.cust, body: { actions: [{ type: "set_quantity", item_id: S.line.D?.[0], quantity: 2 }] } }) },
  { name: "P: položky", run: async (S) => { const r = await S.call("GET", `/store/orders/${S.order.P}?fields=id,*items`, { token: S.cust }); S.line.P = lineIds(r, S.fx.v.sale); return r } },
  { name: "P: samoobsluha (token)", run: async (S) => { const r = await S.call("GET", `/store/orders/${S.order.P}/self-service`, { token: S.cust }); S.ssToken = { ...(S.ssToken ?? {}), P: r.body?.token ?? r.body?.access_token }; return r } },
  { name: "P: reklamace", run: (S) => S.call("POST", `/store/orders/${S.order.P}/claims`, { body: { token: S.ssToken?.P, kind: "reklamace", reason: "Prasklé ucho (celý test).", requested_resolution: "replace", items: [{ id: S.line.P?.[0], quantity: 1 }] } }) },
  { name: "P: žádosti objednávky", run: (S) => S.call("GET", `/store/orders/${S.order.P}/claims?token=${S.ssToken?.P}`) },
  { name: "Z: odstoupení (formulář)", run: async (S) => {
    const o = await S.call("GET", `/store/orders/${S.order.Z}?fields=id,display_id`)
    return S.call("POST", "/store/withdrawals", { body: { name: "Jana Nováková", order_number: String(o.body?.order?.display_id ?? ""), email: S.email("host"), note: "Rozmyslela jsem si to (celý test)." } })
  } },
  { name: "M: poznámka k zakázce", run: (S) => S.call("POST", `/store/made-to-order/${S.order.M}/notes`, { body: { text: "Prosím o trochu zelenější glazuru (celý test)." } }) },
  // Návrat z platby doplatku: žádný otevřený doplatek → {status: "none"}; bez zakázky taky.
  { name: "M: dorovnání doplatku (nic otevřeného)", run: async (S) => [await S.call("POST", `/store/made-to-order/${S.order.M}/reconcile-balance`, { body: {} }), await S.call("POST", `/store/made-to-order/${S.order.D}/reconcile-balance`, { body: {} })] },
  { name: "M: deník zakázky", run: (S) => S.call("GET", `/store/made-to-order/${S.order.M}/notes`) },
  { name: "kurz: čekací listina", run: (S) => S.call("POST", "/store/courses/waitlist", { body: { term_id: S.fx.terms.small, name: "Eva Zákaznická", email: S.email("zakaznik"), phone: "+420777222333", party_size: 2, note: "Klidně i jiný termín." } }) },
  { name: "kurz: rezervace (platba na místě)", run: async (S) => {
    const r = await S.call("POST", "/store/courses/reservations", { body: { term_id: S.fx.terms.family, name: "Eva Zákaznická", email: S.email("zakaznik"), phone: "+420777222333", party_size: 2, children: 1, payment_method: "on_site", terms_accepted: true, exception_ack: true, photo_consent: false } })
    S.reservation = r.body?.reservation_id
    S.resToken = r.body?.token
    return r
  } },
  { name: "kurz: potvrzení rezervace", run: (S) => S.call("POST", `/store/courses/reservations/${S.reservation}/confirm?token=${S.resToken}`, { body: { payment_method: "on_site", token: S.resToken } }) },
  { name: "kurz: moje rezervace", deliberate: "Rezervace hosta se k účtu páruje podle e-mailu jen u ověřeného e-mailu (Medusa i neověřený → cizí rezervace)", run: (S) => S.call("GET", "/store/customers/me/course-reservations", { token: S.cust }) },
  { checkpoint: "po akcích zákazníka" },

  // Admin
  { phase: "Admin: objednávky, platby, expedice, vratky, katalog" },
  { name: "admin přihlášení", run: async (S) => { const r = await S.call("POST", "/auth/user/emailpass", { body: ADMIN, pk: false }); S.adminToken = r.body?.token; return r } },
  { name: "seznam objednávek", run: (S) => S.admin("GET", "/admin/orders?limit=20&offset=0&order=-created_at&fields=id,display_id,email,status,total,currency_code,payment_status,fulfillment_status,*customer,*sales_channel") },
  { name: "hledání objednávek (e-mail)", run: (S) => S.admin("GET", `/admin/orders?q=${encodeURIComponent(S.email("zakaznik"))}&fields=id,display_id,email`) },
  { name: "Denní práce (seznam)", run: (S) => S.admin("GET", "/admin/merchant-orders?limit=50") },
  { name: "P: detail objednávky", run: (S) => S.admin("GET", `/admin/orders/${S.order.P}?fields=*items,*payment_collections,*payment_collections.payments,*fulfillments,+total`) },
  { name: "P: fáze „Připravujeme“", run: (S) => S.admin("PATCH", `/admin/merchant-orders/${S.order.P}`, { stage: "working" }) },
  { name: "P: zaplaceno při vyzvednutí", run: (S) => S.admin("POST", `/admin/merchant-orders/${S.order.P}/pickup-paid`, {}) },
  { name: "P: vyzvednuto", run: (S) => S.admin("PATCH", `/admin/merchant-orders/${S.order.P}`, { stage: "pickup_collected" }) },
  { name: "D: fáze „K odeslání“", run: (S) => S.admin("PATCH", `/admin/merchant-orders/${S.order.D}`, { stage: "shipping" }) },
  { name: "D: štítek ČP (podání)", run: (S) => S.admin("POST", `/admin/merchant-orders/${S.order.D}/label`, { size: "S", packages: 1 }) },
  { name: "D: štítek ČP (čtení)", run: (S) => S.admin("GET", `/admin/merchant-orders/${S.order.D}/label`) },
  // Odběratelé `shipment.created` (vyskladnění balného a doběrečného = nová verze objednávky)
  // doběhnou až po odpovědi; „dobírka zaplacena“ hned za nimi by v Meduse závodila o verzi
  // objednávky (transakce na verzi 5, souhrn verze 6 bez platby). Majitelka mezi kliky čeká.
  { name: "D: předáno dopravci", run: async (S) => { const r = await S.admin("PATCH", `/admin/merchant-orders/${S.order.D}`, { stage: "handover_confirmed" }); await sleep(2000); return r } },
  { name: "D: dobírka zaplacena", run: (S) => S.admin("POST", `/admin/merchant-orders/${S.order.D}/dobirka-paid`, {}) },
  { name: "G: platby objednávky", run: async (S) => { const r = await S.admin("GET", `/admin/orders/${S.order.G}?fields=id,*payment_collections.payments`); S.payG = r.body?.order?.payment_collections?.flatMap((c) => c.payments ?? [])?.[0]?.id; return r } },
  { name: "G: vrátit 100 Kč", run: (S) => S.admin("POST", `/admin/payments/${S.payG}/refund`, { amount: 100, note: "Celý test — částečné vrácení" }) },
  { name: "žádosti o vrácení / reklamace", run: async (S) => { const r = await S.admin("GET", "/admin/return-requests?limit=20"); S.rr = (r.body?.return_requests ?? r.body?.requests ?? []).find((x) => x.order_id === S.order.P)?.id; return r } },
  { name: "P: detail žádosti", run: (S) => S.admin("GET", `/admin/return-requests/${S.rr}/detail`) },
  { name: "P: schválit reklamaci (výměna)", run: (S) => S.admin("POST", `/admin/return-requests/${S.rr}/decide`, { decision: "approve", resolution: "replace", note: "Pošleme nový kus." }) },
  { name: "P: detail žádosti po schválení", run: (S) => S.admin("GET", `/admin/return-requests/${S.rr}/detail`) },
  { name: "žádosti — všechny stavy", run: (S) => S.admin("GET", "/admin/return-requests?status=all&limit=50") },
  { name: "výrobek: úprava", run: (S) => S.admin("POST", `/admin/products/${S.fx.p.sale}`, { title: "Hrnek ve slevě (upraveno)", metadata: { glaze: "zelená" } }) },
  { name: "výrobek: cena varianty", run: (S) => S.admin("POST", `/admin/products/${S.fx.p.sale}/variants/${S.fx.v.sale}`, { prices: [{ amount: 650, currency_code: "czk" }, { amount: 26, currency_code: "eur" }] }) },
  { name: "výrobek: sklad", run: (S) => S.admin("POST", `/admin/inventory-items/${S.fx.saleInv}/location-levels/${S.fx.loc}`, { stocked_quantity: 15 }) },
  { name: "slevový kód: založit", run: (S) => S.admin("POST", "/admin/promotions", { code: `FULLNEW${S.side.toUpperCase() === "A" ? "" : ""}`, type: "standard", status: "active", is_automatic: false, application_method: { type: "percentage", target_type: "order", allocation: "across", value: 15 } }) },
  { name: "nastavení obchodu", run: (S) => S.admin("GET", "/admin/merchant-settings") },
  { name: "poukazy (admin)", run: (S) => S.admin("GET", "/admin/gift-vouchers?limit=20") },
  { name: "štítky mimo obchod (admin)", run: (S) => S.admin("GET", "/admin/shipping-labels") },
  { name: "kurzy (admin)", run: (S) => S.admin("GET", "/admin/courses/terms?limit=20") },
  { checkpoint: "po akcích adminu" },

  // Záměrná odchylka až na konci: Medusa tu založí objednávku navíc (nedoplatek), Rust ne —
  // dřív by posunula čísla objednávek a stav DB ve všech dalších krocích. Srovnání ji pouští až po
  // jobech (`afterJobs`) a kontrolní bod za ní připíše odchylce jen to, co přibylo.
  { phase: "Záměrná odchylka: ComGate hlásí jinou částku", afterJobs: true },
  // výrobek bez skladu — objednávka navíc v Meduse pak nemění zásoby (hlídka skladu v jobech)
  newCart("W"), add("W", "cat1", 1), details("W"), ship("W", "cp-address"), collection("W"),
  session("W", "pp_comgate_comgate", (S) => comgateData(S, "W")),
  comgateSays("W", { status: "PAID", price: 100 }),
  { ...hook("W", "PAID", "W: oznámení PAID s jinou částkou"), deliberate: "ComGate: ověřená cena musí sedět s relací (Medusa zachytí i nedoplatek)" },
  { ...orderFromCart("W"), deliberate: "ComGate: ověřená cena musí sedět s relací (Medusa zachytí i nedoplatek)" },
  { checkpoint: "po záměrné odchylce (Medusa: objednávka s nedoplatkem navíc)", deliberate: "ComGate: ověřená cena musí sedět s relací (Medusa zachytí i nedoplatek a založí objednávku)" },
]
