/**
 * Balné — vlastní položka u KAŽDÉHO produktu (12. 10. 2026, vývojář + majitelka).
 *
 * ## Co platí
 *
 * - Každý produkt má cenu balení v Kč (`product.metadata.packaging_price`,
 *   admin „Cena balení"); nevyplněná = 0 Kč — položka balného je i tak,
 *   jen za „0,-" (vývojář 12. 10.: ať je balné vidět u každého výrobku).
 * - Balné se účtuje VŽDY — i u osobního odběru (rozhodnutí 12. 10.).
 * - Je to samostatná položka hned pod produktem: „Balné — <název>", stejný
 *   počet kusů jako produkt. Tím ho ukáže košík, objednávka, e-mail, admin
 *   i faktura bez dalších výpočtů — stejně jako doběrečné (`dobirka-fee.ts`).
 * - Cizí měna: přepočet kurzem ČNB a zaokrouhlení NAHORU na 0,50
 *   (12,16 → 12,50; 12,46 → 12,50; 12,51 → 13,00). Koruna beze změny.
 *
 * ## Proč ne v ceně dopravy
 *
 * Původní návrh (srpen) balné přičítal k poštovnému přes „počítanou" cenu
 * dopravy. Volby dopravy ale zůstaly s pevnou cenou, takže se balné nikdy
 * nenaúčtovalo — a faktura ho přitom z poštovného „vybalovala" (lež). Balné
 * k produktu navíc patří i u osobního odběru, kde žádná doprava není.
 *
 * ## Identita položky
 *
 * Značka `packaging_fee` v metadatech A žádný variant ani produkt za řádkem
 * — stejně jako u doběrečného. Metadata umí poslat každý klient, ale každá
 * zákaznická routa vyžaduje `variant_id`; řádek bez varianty zakládá jen
 * server. Ke kterému produktu balné patří, říká `packaging_variant_id`
 * (varianta přežije převod košíku na objednávku, id řádku ne).
 *
 * ## Kdy se košík srovná
 *
 * `syncPackagingForCart` je idempotentní (správný košík = žádná změna) a
 * běží při načtení košíku (storefront po každé změně košík znovu čte, takže
 * zákazník balné vidí hned) a před výběrem platby (částka platby už balné
 * obsahuje). Kontrola při dokončení záměrně NENÍ: po zaplacení kartou by
 * mohla zablokovat zaplacenou objednávku. Není ani potřeba — každá změna
 * položek košíku zneplatní platební relaci (Medusa přepočítá kolekci), takže
 * nová platba jde zase přes výběr platby a tedy přes srovnání balného.
 */

import type { ICartModuleService, MedusaContainer } from "@medusajs/framework/types"
import type {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  refreshCartItemsWorkflow,
  refreshPaymentCollectionForCartWorkflow,
} from "@medusajs/medusa/core-flows"
import { decimalDigitsFor, fetchCnbRates, type CnbRateSheet } from "./cnb-rates"
import { toNumber } from "./order-quantity"

import { isPriceOnRequest } from "./price-on-request"
import { shippingClassOf } from "./shipping-rates"
import { isClearanceProduct } from "./clearance"
import { isCustomAmountVoucher } from "./voucher"
import { looksLikeVoucherCode } from "../modules/gift-voucher/code"
import { internationalMethodName, internationalQuoteForItems, isInternationalOptionData } from "./international-shipping-price"
import { GIFT_VOUCHER_MODULE } from "../modules/gift-voucher"
import {
  isPackagingLine,
  isServiceLine,
  PACKAGING_MARKER,
  PACKAGING_PRODUCT_KEY,
  PACKAGING_TITLE,
  PACKAGING_VARIANT_KEY,
  packagingTitleFor,
  withPackagingUnderProducts,
} from "./packaging-lines"

export {
  isPackagingLine,
  PACKAGING_MARKER,
  PACKAGING_PRODUCT_KEY,
  PACKAGING_TITLE,
  PACKAGING_VARIANT_KEY,
  packagingTitleFor,
  packagingVariantOf,
  withPackagingUnderProducts,
} from "./packaging-lines"

export type PackagingLineLike = {
  id?: string
  title?: string | null
  product_title?: string | null
  quantity?: unknown
  unit_price?: unknown
  is_discountable?: boolean | null
  metadata?: Record<string, unknown> | null
  variant_id?: string | null
  product_id?: string | null
  product?: { title?: string | null; metadata?: Record<string, unknown> | null } | null
}

/**
 * Balné a dárkový poukaz (30. 10. 2026, vývojář).
 *
 * Slevové kódy se balného netýkat nemají — proto má řádek balného
 * `is_discountable: false`. Jenže poukaz je v Meduse taky slevová akce, a ten
 * balné krýt MÁ: jsou to peníze zaplacené dopředu, ne sleva. Zákazník s
 * poukazem na 840 Kč a košíkem za 890 (840 zboží + 50 balné) jinak zůstal
 * s padesátikorunou k doplacení a pokladna po něm chtěla platbu za něco, co
 * dávno zaplatil.
 *
 * Medusa to rozlišit neumí — `is_discountable: false` vyřadí řádek ze VŠECH
 * akcí (`@medusajs/promotion`, compute-actions/line-items). Vlajka se proto
 * překlápí podle košíku: je-li v něm uplatněný poukaz, balné na akce slyší;
 * jakmile poukaz zmizí, vrátí se zpátky. Srovnává to tatáž synchronizace,
 * která balné zakládá, takže to projde při každém čtení košíku.
 *
 * Cena: poukaz s uplatněným slevovým kódem naráz by balné pustil i tomu kódu.
 * Je to pár desetikorun ve vzácné kombinaci — proti tomu, že poukaz jinak
 * nikdy nepokryje celou objednávku.
 */
export const voucherCodeCandidates = (cart: {
  promotions?: Array<{ code?: string | null } | null> | null
}): string[] => [
  ...new Set(
    (cart?.promotions ?? [])
      .map((promotion) => String(promotion?.code ?? ""))
      .filter((code) => looksLikeVoucherCode(code))
  ),
]

/**
 * Leží v košíku uplatněný poukaz? Tvar kódu sám nestačí — osmiznakový kód
 * z abecedy poukazů si může majitelka vymyslet i jako slevový („HRNEK234"), a ten
 * by balné krýt neměl. Rozhodne tedy tabulka poukazů; dotaz jde jen tehdy,
 * když v košíku nějaký takový kód vůbec je.
 */
export const cartHasVoucherPromotion = async (
  container: MedusaContainer,
  cart: { promotions?: Array<{ code?: string | null } | null> | null }
): Promise<boolean> => {
  const candidates = voucherCodeCandidates(cart)
  if (!candidates.length) return false
  try {
    const service = container.resolve(GIFT_VOUCHER_MODULE) as {
      listGiftVouchers: (filters: unknown) => Promise<unknown[]>
    }
    const found = await service.listGiftVouchers({ code: candidates })
    return (found ?? []).length > 0
  } catch {
    // Modul nedostupný — radši balné nechat jako dosud než rozdávat slevu.
    return false
  }
}

/** Cena balení produktu v Kč; nevyplněná / nesmysl = 0. */
export const packagingPriceCzkOf = (metadata: Record<string, unknown> | null | undefined): number => {
  const raw = metadata?.packaging_price
  if (raw === null || raw === undefined || raw === "") return 0
  const parsed = typeof raw === "number" ? raw : Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : 0
}

/**
 * Nahoru na nejbližší 0,50 (12,16 → 12,50; 12,51 → 13). Drobná tolerance,
 * ať 12,50 zůstane 12,50 i po plovoucí čárce (12,5000000001).
 */
export const roundUpToHalf = (value: number): number => {
  if (!(value > 0)) return 0
  const cents = Math.round(value * 100)
  return Math.ceil(cents / 50) / 2
}

/**
 * Cena balení za kus v měně košíku. Koruna = jak je zadaná; cizí měna =
 * kurz ČNB a nahoru na 0,50 (měna bez desetin — HUF, JPY — nahoru na celé).
 * `null` = cizí měnu nejde ocenit (chybí kurz) — volající pak nic nemění.
 */
export const packagingUnitPrice = (
  czk: number,
  currencyCode: string | null | undefined,
  sheet: CnbRateSheet | null
): number | null => {
  if (!(czk > 0)) return 0
  const currency = String(currencyCode ?? "czk").toUpperCase()
  if (currency === "CZK") return Math.round(czk * 100) / 100
  const rate = sheet?.rates.get(currency)
  if (!rate) return null
  const converted = czk / (rate.rate / rate.amount)
  return decimalDigitsFor(currency) === 0 ? Math.ceil(converted - 1e-9) : roundUpToHalf(converted)
}

export type PackagingPlan = {
  add: Array<{
    variant_id: string
    product_id: string | null
    title: string
    quantity: number
    unit_price: number
    /** Smí na balné slevová akce? Jen s uplatněným poukazem — viz `cartHasVoucherPromotion`. */
    is_discountable: boolean
  }>
  /** `quantity_changed` = nesedí počet kusů (strukturální vada, ne jen cena/název). */
  update: Array<{
    id: string
    quantity: number
    unit_price: number
    title: string
    is_discountable: boolean
    quantity_changed: boolean
  }>
  remove_ids: string[]
}

/**
 * Čistý plánovač: z řádků košíku (produkty i už existující balné) a ceny
 * balení za kus (v měně košíku) určí, co přidat, upravit a smazat, aby u
 * KAŽDÉ varianty byla PRÁVĚ JEDNA položka balného se stejným počtem kusů —
 * i za 0 Kč, když výrobek cenu balení nemá. Idempotentní — správný košík
 * dá prázdný plán.
 *
 * `unitPriceFor` vrací `null`, když cenu nejde určit (chybí kurz): existující
 * položka se pak nechá být a nová se nepřidá — radši nic než špatné číslo.
 */
export const planPackaging = (input: {
  items: PackagingLineLike[]
  unitPriceFor: (item: PackagingLineLike) => number | null
  /** Košík má uplatněný dárkový poukaz → balné smí krýt (výchozí ne). */
  discountable?: boolean
}): PackagingPlan => {
  const items = input.items ?? []
  const discountable = Boolean(input.discountable)
  const products = new Map<
    string,
    { variant_id: string; product_id: string | null; title: string; quantity: number; unit: number | null }
  >()
  for (const item of items) {
    if (!item?.variant_id || isPackagingLine(item)) continue
    // Doběrečné a jiné servisní řádky nemají variantu — sem nedojdou.
    const key = String(item.variant_id)
    const existing = products.get(key)
    const quantity = Math.max(0, Math.round(toNumber(item.quantity)))
    if (existing) {
      existing.quantity += quantity
      continue
    }
    products.set(key, {
      variant_id: key,
      product_id: item.product_id ?? null,
      title: packagingTitleFor(item.product_title ?? item.product?.title ?? item.title),
      quantity,
      unit: input.unitPriceFor(item),
    })
  }

  const plan: PackagingPlan = { add: [], update: [], remove_ids: [] }
  const seen = new Set<string>()
  for (const line of items.filter(isPackagingLine)) {
    const key = String(line.metadata?.[PACKAGING_VARIANT_KEY] ?? "")
    const product = products.get(key)
    if (!product || seen.has(key) || product.quantity <= 0) {
      // Bez produktu (odebraný) nebo duplicitní.
      plan.remove_ids.push(String(line.id))
      continue
    }
    seen.add(key)
    if (product.unit === null) continue // cenu teď nejde určit — nechat být
    const quantityOk = Math.round(toNumber(line.quantity)) === product.quantity
    const priceOk = Math.abs(toNumber(line.unit_price) - product.unit) < 0.005
    const titleOk = (line.title ?? "") === product.title
    // Poukaz přibyl nebo zmizel — balné musí přepnout, jinak na něj akce
    // nedosáhne (nebo naopak dosáhne i obyčejný slevový kód).
    const discountOk = (line.is_discountable ?? false) === discountable
    if (!quantityOk || !priceOk || !titleOk || !discountOk) {
      plan.update.push({
        id: String(line.id),
        quantity: product.quantity,
        unit_price: product.unit,
        title: product.title,
        is_discountable: discountable,
        quantity_changed: !quantityOk,
      })
    }
  }
  for (const product of products.values()) {
    if (seen.has(product.variant_id) || product.quantity <= 0) continue
    if (product.unit === null || product.unit < 0) continue
    plan.add.push({
      variant_id: product.variant_id,
      product_id: product.product_id,
      title: product.title,
      quantity: product.quantity,
      unit_price: product.unit,
      is_discountable: discountable,
    })
  }
  return plan
}

export const isEmptyPlan = (plan: PackagingPlan): boolean =>
  !plan.add.length && !plan.update.length && !plan.remove_ids.length

// --- kurzy ČNB (jen pro cizí měny) -------------------------------------------

const RATES_TTL_MS = 6 * 60 * 60 * 1000
let cachedSheet: { sheet: CnbRateSheet; at: number } | null = null

/** Kurzovní lístek s cache na 6 h; při výpadku ČNB poslední dobrý. */
export const cnbSheetCached = async (): Promise<CnbRateSheet | null> => {
  if (cachedSheet && Date.now() - cachedSheet.at < RATES_TTL_MS) {
    return cachedSheet.sheet
  }
  try {
    const sheet = await fetchCnbRates()
    cachedSheet = { sheet, at: Date.now() }
    return sheet
  } catch {
    return cachedSheet?.sheet ?? null
  }
}

// --- košík ----------------------------------------------------------------------

const CART_FIELDS = [
  "id",
  "currency_code",
  "completed_at",
  "items.id",
  "items.title",
  "items.product_title",
  "items.quantity",
  "items.unit_price",
  "items.is_discountable",
  "items.metadata",
  "items.variant_id",
  "items.product_id",
  "items.product.title",
  "items.product.metadata",
  "items.product.id",
  // Hmotnost pro dopravu do zahraničí (razítko ship_weight_g, 19. 11. 2026).
  "items.product.weight",
  "items.variant.weight",
  // Doprava do zahraničí: název podle vybrané (nejlevnější) služby ČP.
  "shipping_methods.id",
  "shipping_methods.name",
  "shipping_methods.shipping_option_id",
  "shipping_address.country_code",
  // Poukaz v košíku rozhoduje o tom, jestli smí akce na balné — viz
  // `cartHasVoucherPromotion`.
  "promotions.code",
]

const cartLocks = new Map<string, Promise<unknown>>()

/** Jeden běh na košík naráz — souběžná čtení košíku nesmí balné zdvojit. */
const withCartLock = async <T>(cartId: string, fn: () => Promise<T>): Promise<T> => {
  const previous = cartLocks.get(cartId) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(fn)
  cartLocks.set(cartId, run)
  try {
    return await run
  } finally {
    if (cartLocks.get(cartId) === run) cartLocks.delete(cartId)
  }
}

/**
 * Výrobky s „Bez slev. kódů" (`metadata.no_promo`) a dárkový poukaz
 * (2. 11. 2026, vývojář: „dárkový poukaz lze, ale všechny slevy jinak ne").
 *
 * Stejný problém jako u balného: `no_promo` vypíná `product.discountable`,
 * řádek košíku má `is_discountable: false` a Medusa ho vynechá ze VŠECH akcí
 * — i z poukazu, který jsou peníze zaplacené předem, ne sleva. Proto se
 * vlajka na řádcích těchto výrobků překlápí podle košíku stejně jako u balného.
 * Výprodej a poukaz samotný zůstávají vyloučené (OP čl. XI: poukaz se
 * neodečítá ze zboží ve slevě; poukazem se nekupuje poukaz).
 *
 * Cena je stejná jako u balného: poukaz a slevový kód naráz pustí na takový
 * výrobek i ten kód. Vzácná kombinace, vědomě.
 */
const noPromoFlipsFor = (
  items: any[],
  voucher: boolean
): { id: string; is_discountable: boolean }[] =>
  (items ?? [])
    .filter((item) => {
      const product = item?.product
      const meta = (product?.metadata ?? {}) as Record<string, unknown>
      if (meta.no_promo !== true) return false
      if (isClearanceProduct(product)) return false
      if (meta.gift_voucher === true || meta.gift_voucher === "true" || isCustomAmountVoucher(meta)) return false
      return (item?.is_discountable ?? false) !== voucher
    })
    .map((item) => ({ id: String(item.id), is_discountable: voucher }))

/**
 * Razítka zásilky na řádcích výrobků (16. 11. 2026): `ship_class`
 * (male/velke/poukaz) a `ship_fragile`; od 19. 11. i `ship_weight_g` —
 * hmotnost kusu v gramech (`product.weight` z Produkty+, jinak varianta,
 * `null` = neznámá) pro cenu České pošty do zahraničí. Cenu dopravy počítá poskytovatel,
 * který do produktů nevidí — čte jen řádky košíku (lib/shipping-rates).
 * Vrací jen řádky, kde razítko chybí nebo nesedí; metadata celá (sloučená),
 * ať se nic jiného na řádku neztratí.
 */
const shipStampsFor = (items: any[]): { id: string; metadata: Record<string, unknown> }[] =>
  (items ?? [])
    .filter((item) => item?.product && !isServiceLine(item))
    .map((item) => {
      const productMeta = (item.product?.metadata ?? {}) as Record<string, unknown>
      const shipClass = shippingClassOf(productMeta)
      const fragile = productMeta.fragile === true || productMeta.fragile === "true"
      const meta = (item.metadata ?? {}) as Record<string, unknown>
      const grams = Number(item.product?.weight ?? item.variant?.weight ?? 0)
      const weight = Number.isFinite(grams) && grams > 0 ? Math.round(grams) : null
      if (
        meta.ship_class === shipClass &&
        meta.ship_fragile === fragile &&
        (meta.ship_weight_g ?? null) === weight
      )
        return null
      return {
        id: String(item.id),
        metadata: { ...meta, ship_class: shipClass, ship_fragile: fragile, ship_weight_g: weight },
      }
    })
    .filter((entry) => entry !== null) as { id: string; metadata: Record<string, unknown> }[]

/** Plán pro košík (bez zápisu) — sdílí ho synchronizace i kontrola dokončení. */
/**
 * Doprava do zahraničí (19. 11. 2026, vývojář): pokladna vybírá nejlevnější
 * službu ČP podle hmotnosti a země — a zákazník i majitelka musí vidět,
 * KTERÁ to je. Název zvolené dopravy v košíku se proto přepíše na službu
 * („Česká pošta – Obchodní balík do zahraničí (do 3 kg)"); objednávka ho
 * zdědí, takže ho ukáže pokladna, detail objednávky, e-maily, PDF i faktura.
 * Počítá se z řádků i s právě otiskovanými razítky hmotnosti.
 */
const internationalRenameFor = async (
  container: MedusaContainer,
  cart: any,
  stamps: { id: string; metadata: Record<string, unknown> }[]
): Promise<{ id: string; name: string } | null> => {
  const methods = ((cart?.shipping_methods ?? []) as any[]).filter((method) => method?.shipping_option_id)
  if (!methods.length) return null
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: options } = await query.graph({
    entity: "shipping_option",
    fields: ["id", "data"],
    filters: { id: [...new Set(methods.map((method) => method.shipping_option_id))] },
  })
  const dataById = new Map((options as any[]).map((option) => [option.id, option.data]))
  const stampById = new Map(stamps.map((stamp) => [stamp.id, stamp.metadata]))
  const items = ((cart.items ?? []) as any[]).map((item) =>
    stampById.has(item.id) ? { ...item, metadata: stampById.get(item.id) } : item
  )
  for (const method of methods) {
    const data = dataById.get(method.shipping_option_id)
    if (!isInternationalOptionData(data)) continue
    const quote = internationalQuoteForItems(data, cart.shipping_address?.country_code, items)
    const name = internationalMethodName(quote)
    if (name !== method.name) return { id: String(method.id), name }
  }
  return null
}

export const planPackagingForCart = async (
  container: MedusaContainer,
  cartId: string
): Promise<{
  cart: any
  plan: PackagingPlan
  noPromoFlips: { id: string; is_discountable: boolean }[]
  shipStamps: { id: string; metadata: Record<string, unknown> }[]
  shipRename: { id: string; name: string } | null
} | null> => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "cart",
    fields: CART_FIELDS,
    filters: { id: cartId },
  })
  const cart = (data as any[])[0]
  if (!cart || cart.completed_at) return null
  const currency = String(cart.currency_code ?? "czk").toLowerCase()
  const sheet = currency === "czk" ? null : await cnbSheetCached()
  const voucher = await cartHasVoucherPromotion(container, cart)
  const plan = planPackaging({
    // Cena po domluvě (lib/price-on-request.ts): balné je součástí domluvené
    // ceny, v košíku za 0 Kč se neúčtuje. Bez řádku zboží plán jeho balné odebere.
    items: ((cart.items ?? []) as PackagingLineLike[]).filter(
      (item: any) => !isPriceOnRequest(item?.product?.metadata)
    ),
    unitPriceFor: (item) =>
      packagingUnitPrice(packagingPriceCzkOf(item.product?.metadata), currency, sheet),
    discountable: voucher,
  })
  const shipStamps = shipStampsFor(cart.items ?? [])
  const shipRename = await internationalRenameFor(container, cart, shipStamps).catch(() => null)
  return {
    cart,
    plan,
    noPromoFlips: noPromoFlipsFor(cart.items ?? [], voucher),
    shipStamps,
    shipRename,
  }
}

/**
 * Srovná položky balného v košíku. Když se něco změnilo a košík už má
 * platební kolekci, přepočítá její částku (a zahodí staré relace) — stejně
 * jako doběrečné, ať platba nikdy nejde na starou částku.
 */
export const syncPackagingForCart = async (
  container: MedusaContainer,
  cartId: string
): Promise<{ changed: boolean }> =>
  withCartLock(cartId, async () => {
    const planned = await planPackagingForCart(container, cartId)
    if (
      !planned ||
      (isEmptyPlan(planned.plan) &&
        !planned.noPromoFlips.length &&
        !planned.shipStamps.length &&
        !planned.shipRename)
    ) {
      return { changed: false }
    }
    const { plan } = planned

    const cartModule = container.resolve<ICartModuleService>(Modules.CART)
    /* Název dopravy až po přepočtech (ty mohou volbu dopravy přecenit). */
    const prejmenovat = async () => {
      if (!planned.shipRename) return
      await cartModule.updateShippingMethods([planned.shipRename]).catch(() => undefined)
    }
    if (
      isEmptyPlan(plan) &&
      !planned.noPromoFlips.length &&
      !planned.shipStamps.length
    ) {
      await prejmenovat()
      return { changed: true }
    }
    for (const stamp of planned.shipStamps) {
      await cartModule.updateLineItems(stamp.id, { metadata: stamp.metadata })
    }
    for (const flip of planned.noPromoFlips) {
      await cartModule.updateLineItems(flip.id, { is_discountable: flip.is_discountable })
    }
    if (plan.remove_ids.length) {
      await cartModule.deleteLineItems(plan.remove_ids)
    }
    for (const entry of plan.update) {
      await cartModule.updateLineItems(entry.id, {
        quantity: entry.quantity,
        unit_price: entry.unit_price,
        title: entry.title,
        is_discountable: entry.is_discountable,
      })
    }
    if (plan.add.length) {
      await cartModule.addLineItems(
        plan.add.map((entry) => ({
          cart_id: cartId,
          title: entry.title,
          quantity: entry.quantity,
          unit_price: entry.unit_price,
          // Bez varianty — přepočty košíku ji nesmí zkoušet přecenit.
          is_custom_price: true,
          // Slevové kódy se balného netýkají — jen dárkový poukaz, a ten
          // vlajku překlápí (viz `cartHasVoucherPromotion`).
          is_discountable: entry.is_discountable,
          // Nic se nebalí zvlášť — mimo seznamy k vyskladnění.
          requires_shipping: false,
          metadata: {
            [PACKAGING_MARKER]: true,
            [PACKAGING_VARIANT_KEY]: entry.variant_id,
            ...(entry.product_id ? { [PACKAGING_PRODUCT_KEY]: entry.product_id } : {}),
          },
        }))
      )
    }

    /*
     * S uplatněnou akcí (slevový kód, dárkový poukaz) nestačí srovnat částku
     * platby: změna řádků mění i to, jak se akce rozpouští — a u poukazu se
     * navíc právě překlopilo `is_discountable` balného, takže bez přepočtu by
     * zůstala stará sleva a zákazník by viděl doplatek za něco, co poukaz
     * kryje. `refreshCartItemsWorkflow` je tatáž cesta, kterou volá Medusa po
     * přidání položky — srovná akce, daně i platební kolekci.
     */
    /* Změněné razítko zásilky = jiná cena dopravy: přepočet celého košíku
       přecení i už zvolenou dopravu (refreshCartItems → shipping methods). */
    if ((planned.cart?.promotions ?? []).length || planned.shipStamps.length) {
      await refreshCartItemsWorkflow(container)
        .run({ input: { cart_id: cartId, force_refresh: true } })
        .catch(() => undefined)
      await prejmenovat()
      return { changed: true }
    }

    await refreshPaymentCollectionForCartWorkflow(container)
      .run({ input: { cart_id: cartId } })
      .catch(() => undefined)
    await prejmenovat()
    return { changed: true }
  })

/**
 * Middleware pro `GET /admin/orders/:id` (vývojář 12. 10. 2026): nativní detail
 * objednávky v adminu („Souhrn") vypisuje položky v pořadí z API, takže balné
 * skončilo kdekoli. Před odesláním odpovědi se položky přeřadí — balné hned
 * pod svým výrobkem — a balné pod výrobkem dostane název „↳ Balné", ať se
 * čte jako jeho podpoložka. Jen pro tuhle odpověď: v databázi, na faktuře
 * ani v e-mailech se nic nemění.
 */
export const packagingUnderProductsInAdminOrder = () => {
  return (_req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
    const json = res.json.bind(res)
    res.json = ((body: any) => {
      try {
        const items = body?.order?.items
        if (Array.isArray(items) && items.some(isPackagingLine)) {
          const ordered = withPackagingUnderProducts(items)
          body.order.items = ordered.map((item: any, index: number) => {
            const previous = ordered[index - 1] as any
            const underItsProduct =
              isPackagingLine(item) &&
              previous &&
              !isPackagingLine(previous) &&
              previous.variant_id &&
              item.metadata?.[PACKAGING_VARIANT_KEY] === previous.variant_id
            return underItsProduct ? { ...item, title: `↳ ${PACKAGING_TITLE}` } : item
          })
        }
      } catch {
        // Přeřazení je jen kosmetika — odpověď nesmí kvůli němu spadnout.
      }
      return json(body)
    }) as typeof res.json
    next()
  }
}

/**
 * Middleware pro `GET /store/carts/:id`: košík se srovná dřív, než ho route
 * vrátí — storefront po každé změně (přidání, množství, odebrání, měna) košík
 * znovu čte, takže zákazník balné vidí hned. Chyba čtení košík neshodí.
 */
export const syncPackagingOnCartRead = () => {
  return async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    try {
      if (req.params.id) {
        await syncPackagingForCart(req.scope, req.params.id)
      }
    } catch (error) {
      req.scope
        .resolve(ContainerRegistrationKeys.LOGGER)
        .warn(
          `[balné] Srovnání košíku ${req.params.id} selhalo: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
    }
    next()
  }
}

/**
 * Middleware pro výběr platby (`POST /store/payment-collections/:id/payment-sessions`)
 * — jediné hrdlo, kterým jde každá pokladna. Balné se srovná PŘED vznikem
 * relace, takže platba je vždy na částku i s balným. Selhání = chyba (radši
 * než platba na špatnou částku).
 */
export const syncPackagingOnPaymentSession = () => {
  return async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    try {
      const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
      const { data } = await query.graph({
        entity: "cart_payment_collection",
        fields: ["cart_id"],
        filters: { payment_collection_id: req.params.id },
      })
      const cartId = (data[0] as any)?.cart_id
      if (cartId) {
        await syncPackagingForCart(req.scope, cartId)
      }
      next()
    } catch (error) {
      next(error)
    }
  }
}
