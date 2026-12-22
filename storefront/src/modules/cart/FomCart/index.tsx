/*
 * Košík (/cart) v podobě Family of Move — port kroku 01 z prototypu
 * 06-kosik-a-pokladna (+ 11-telefon-a-tablet/checkout). Data a akce jsou
 * dál z Medusy (`@lib/data/cart`): počet kusů ±, odebrání, slevový kód
 * a dárkové poukazy, nastavení poukazu, balné, doběrečné, zakázky, cena
 * po domluvě, doprava „od …", doprava zdarma, DPH.
 *
 * Studio — bloky stránky `kosik` (getPageContentFull("kosik")):
 *   kosik.hlavicka  title „Košík"; items: pocet.prazdny „prázdný"
 *   kosik.doprava   items: chybi „Do dopravy zdarma ti chybí", splneno „Doprava zdarma",
 *                   splneno.konec „✓ máš ji v kapse", zdarma-od „zdarma od"
 *   kosik.polozky   items: odebrat „Odebrat", odebrat.sadu „Odebrat sadu", za-kus „/ ks",
 *                   pozdeji „Uložit na později" (jen přihlášený → účet › Oblíbené),
 *                   pokracovat „← Pokračovat v nákupu"
 *   kosik.kod       items: nadpis „Slevový kód", placeholder „Máš kód?", tlacitko „Použít"
 *   kosik.souhrn    title „Shrnutí"; items: mezisoucet, doprava, doprava.vyber „vybereš dál",
 *                   celkem, dph „vč. DPH", pokladna „K pokladně", vyhoda.odber (jen když je
 *                   osobní odběr zdarma), vyhoda.vraceni, vyhoda.podpora, prodava „Prodává"
 *   kosik.prazdno   items: stitek „Zatím nic", text „Košík je prázdný. Mikina na trénink
 *                   ale nepočká.", tlacitko „Do e-shopu"
 *   kosik.pridej    title „Přihoď k tomu", headline „maličkosti pro klan"
 *   kosik.ucet      title „Máš u nás účet?", body (výchozí = Texty obchodu › kosik.prihlaseni);
 *                   items: tlacitko „Přihlásit se"
 *
 * Právní a provozní věty (doručení / platby § 11a ZOS, balení, poukaz,
 * doběrečné, cena po domluvě, jeden kód…) zůstávají v administraci › Texty
 * obchodu (`getTexty`) — stejné znění jako dřívější košík.
 */
import type { HttpTypes, StoreCartShippingOption } from "@medusajs/types"

import { listCartOptions, listProductionLeadTimes } from "@lib/data/cart"
import { listCartShippingMethods } from "@lib/data/fulfillment"
import { getMerchantIdentity } from "@lib/data/merchant"
import { listProducts } from "@lib/data/products"
import { iconOf } from "@modules/store/FomStore/catalogue"
import { EditableText } from "@c3studium/valecms/texts"
import type { ShopTextKey } from "@lib/constants/texty"
import { getTexty } from "@lib/data/texty"
import { isMadeToOrderLine } from "@lib/util/commission"
import { isGiftVoucherProduct } from "@lib/util/gift-voucher-code"
import { getProductPrice } from "@lib/util/get-product-price"
import { isPriceOnRequest } from "@lib/util/price-on-request"
import { productLines } from "@lib/util/packaging"
import { variantAvailability, isPurchasable, type Availability } from "@lib/util/availability"
import type { CopyBlocks } from "@lib/util/site-copy"
import { shippingFromOptions } from "@modules/cart/shipping-from"
import FomSteps from "@modules/checkout/FomSteps"

import CartView from "./CartView"
import type { FreeShipping, UpsellProduct } from "./types"
import s from "./style.module.scss"

export default async function FomCart({
  cart,
  customer,
  copy,
  countryCode,
}: {
  cart: HttpTypes.StoreCart | null
  customer: HttpTypes.StoreCustomer | null
  copy: CopyBlocks
  countryCode: string
}) {
  const hasItems = Boolean(cart?.items?.length)

  const [texty, merchant, shippingMethods, options, leadTimes, upsell, stock] = await Promise.all([
    getTexty(),
    getMerchantIdentity(),
    /* „Doprava od …", dokud není zvolená (§ 1820 OZ) — pro TENHLE košík. */
    cart && hasItems && !(cart.shipping_methods?.length ?? 0)
      ? listCartShippingMethods(cart.id).catch(() => null)
      : Promise.resolve(null),
    /* Ceník dopravy s pravidly — z něj doprava zdarma (jako šuplík košíku). */
    cart && hasItems
      ? listCartOptions()
          .then((r) => r.shipping_options as StoreCartShippingOption[])
          .catch(() => [] as StoreCartShippingOption[])
      : Promise.resolve([] as StoreCartShippingOption[]),
    /* Záloha % a lhůta zakázek ze profilu výroby (štítek u položky). */
    cart && hasItems ? madeToOrderTermsOf(cart) : Promise.resolve([]),
    upsellOf(cart, countryCode),
    stockOf(cart, countryCode),
  ])

  const shippingFrom = shippingMethods ? shippingFromOptions(shippingMethods, cart) : null
  const freeShipping = cart ? freeShippingOf(cart, options) : null

  const euro = cart?.region?.currency_code?.toLowerCase() === "eur"

  const veta = (id: ShopTextKey) => (texty[id] ? <EditableText key={id} id={id} /> : null)

  return (
    <div className={s.page} data-fom-page="kosik" data-testid="cart-container">
      <FomSteps current="kosik" />
      <CartView
        cart={cart}
        signedIn={Boolean(customer)}
        blocks={{
          head: copy["kosik.hlavicka"],
          free: copy["kosik.doprava"],
          lines: copy["kosik.polozky"],
          promo: copy["kosik.kod"],
          summary: copy["kosik.souhrn"],
          empty: copy["kosik.prazdno"],
          upsell: copy["kosik.pridej"],
          account: copy["kosik.ucet"],
        }}
        notes={{
          packing: texty["kosik.baleni"],
          delivery: veta(euro ? "kosik.doruceni_sk" : "kosik.doruceni_cz"),
          payments: veta(euro ? "kosik.platby_sk" : "kosik.platby_cz"),
          account: texty["kosik.prihlaseni"],
        }}
        shippingFrom={shippingFrom}
        freeShipping={freeShipping}
        madeToOrderTerms={leadTimes}
        upsell={upsell}
        stock={stock}
        seller={merchant.name}
        countryCode={countryCode}
      />
    </div>
  )
}

/** Záloha a lhůta zakázek — jen když v košíku nějaká je. */
async function madeToOrderTermsOf(cart: HttpTypes.StoreCart) {
  const lines = ((cart.items ?? []) as any[]).filter(isMadeToOrderLine)
  if (!lines.length) return []
  return listProductionLeadTimes(
    lines.map((item) => ({
      id: item.id,
      product_id: item.product_id,
      variant_id: item.variant_id,
      title: item.product_title ?? item.title,
    }))
  ).catch(() => [])
}

/**
 * Doprava zdarma — stejné pravidlo jako šuplík košíku (FomChrome) a
 * `FreeShippingPriceNudge`: cena dopravy 0 s pravidlem `item_total` v měně
 * košíku. Bez takové ceny v ceníku `null` → pruh se nekreslí.
 */
function freeShippingOf(
  cart: HttpTypes.StoreCart,
  options: StoreCartShippingOption[]
): FreeShipping | null {
  for (const option of options ?? []) {
    for (const price of option.prices ?? []) {
      if (price.currency_code !== cart.currency_code || price.amount !== 0) continue
      const rule = (price.price_rules ?? []).find((r) => r.attribute === "item_total")
      if (!rule) continue
      const current = Number(cart.item_total ?? 0)
      const target = Number(rule.value)
      const op = rule.operator
      const reached =
        op === "gt"
          ? current > target
          : op === "gte"
            ? current >= target
            : op === "lt"
              ? current < target
              : op === "lte"
                ? current <= target
                : current === target
      const remaining =
        reached || op === "lt" || op === "lte"
          ? 0
          : Math.max(0, target + (op === "gt" ? 1 : 0) - current)
      return {
        reached,
        remaining,
        target,
        percentage: Math.max(0, Math.min(100, target > 0 ? (current / target) * 100 : 100)),
      }
    }
  }
  return null
}

/**
 * Dostupnost kusů v košíku podle varianty. Košík sám zásobu neposílá, jen
 * výrobky. Co se nepodaří zjistit, tu chybí a štítek se u řádku nekreslí.
 */
async function stockOf(
  cart: HttpTypes.StoreCart | null,
  countryCode: string
): Promise<Record<string, Availability>> {
  const ids = Array.from(new Set((cart?.items ?? []).map((item) => item.product_id).filter(Boolean)))
  if (!ids.length) return {}
  try {
    const { response } = await listProducts({
      countryCode,
      queryParams: { id: ids, limit: ids.length, fields: "id,*variants,+variants.inventory_quantity" } as any,
    })
    return Object.fromEntries(
      response.products
        .flatMap((product) => product.variants ?? [])
        .filter((variant) => !variant.manage_inventory || variant.inventory_quantity != null)
        .map((variant) => [variant.id, variantAvailability(variant)])
    )
  } catch {
    return {}
  }
}

/**
 * „Přihoď k tomu" — až tři levné kusy z doplňků, které v košíku ještě nejsou.
 * Jedna koupitelná varianta → přidá se rovnou „+"; víc variant → odkaz na
 * výrobek (velikost/barvu si zákazník vybere tam). Poukazy a ceny po domluvě
 * se nenabízejí. Selhání = sekce se nekreslí.
 */
async function upsellOf(
  cart: HttpTypes.StoreCart | null,
  countryCode: string
): Promise<UpsellProduct[]> {
  try {
    const { response } = await listProducts({
      countryCode,
      queryParams: {
        limit: 40,
        fields:
          "id,title,handle,thumbnail,+metadata,*categories,*variants,*variants.calculated_price,+variants.inventory_quantity",
      } as any,
    })
    const inCart = new Set(
      productLines(cart?.items ?? []).map((item) => item.product_id).filter(Boolean)
    )

    const candidates = response.products
      .filter((product) => !inCart.has(product.id))
      .filter(
        (product) =>
          !isGiftVoucherProduct(product.metadata as Record<string, unknown> | null) &&
          !isPriceOnRequest(product.metadata as Record<string, unknown> | null)
      )
      .map((product) => {
        const price = getProductPrice({ product }).cheapestPrice
        const buyable = (product.variants ?? []).filter((variant) =>
          isPurchasable(variantAvailability(variant))
        )
        const accessory = (product.categories ?? []).some(
          (category) => category?.handle === "doplnky"
        )
        return { product, price, buyable, accessory }
      })
      .filter((entry) => entry.price && entry.buyable.length > 0)
      .sort(
        (a, b) =>
          Number(b.accessory) - Number(a.accessory) ||
          (a.price!.calculated_price_number ?? 0) - (b.price!.calculated_price_number ?? 0)
      )
      .slice(0, 3)

    return candidates.map(({ product, price, buyable }) => ({
      id: product.id,
      handle: product.handle ?? "",
      title: product.title ?? "",
      thumbnail: product.thumbnail ?? product.images?.[0]?.url ?? null,
      icon: iconOf(product, (product.categories ?? []).flatMap((category) => (category?.handle ? [category.handle] : []))),
      price: price!.calculated_price,
      from: (product.variants?.length ?? 0) > 1,
      variantId: buyable.length === 1 && (product.variants?.length ?? 0) === 1 ? buyable[0].id : null,
    }))
  } catch {
    return []
  }
}
