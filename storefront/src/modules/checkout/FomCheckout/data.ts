import "server-only"

import { listCartShippingMethods } from "@lib/data/fulfillment"
import { listProductionLeadTimes } from "@lib/data/cart"
import {
  listCartPaymentMethods,
  listComgatePaymentMethods,
} from "@lib/data/payment"
import { getShopStatus } from "@lib/data/shop-status"
import { isComgate, isPickupFulfillment } from "@lib/constants"
import { isBalikovnaOption } from "@lib/util/balikovna"
import { isMadeToOrderLine } from "@lib/util/commission"
import {
  cartAllowsDobirka,
  countryAllowsDobirka,
  deliveryCollectsDobirka,
} from "@lib/util/dobirka"
import { deliveryRestrictionFor } from "@lib/util/fragile"
import type { ProductionPaymentMode } from "@lib/util/made-to-order"
import { vacationSentence } from "@lib/util/vacation"
import { shippingFromOptions } from "@modules/cart/shipping-from"
import type { HttpTypes } from "@medusajs/types"

import type { CheckoutData } from "./types"

/**
 * Všechno, co pokladna potřebuje ze serveru, jedním voláním.
 *
 * Logika je 1:1 ze staré šablony `templates/checkout-form` (doprava, platby,
 * ComGate, dobírka, osobní odběr, omezení dopravy u křehkého zboží a zakázek,
 * dovolená, výrobní lhůty) — jen místo vykreslení kroků vrací data, ze kterých
 * je kreslí nová pokladna Family of Move. Starou šablonu nechává být (jiné
 * cesty ji ještě importují).
 */
export async function loadCheckoutData({
  cart,
  countryCode,
  productionMode,
}: {
  cart: HttpTypes.StoreCart
  countryCode: string
  productionMode: ProductionPaymentMode | null
}): Promise<CheckoutData | null> {
  const regionID = cart.region?.id ?? ""

  // Všechno najednou — metody ComGate jsou nejpomalejší dotaz.
  const [shippingMethods, paymentMethods, allComgateMethods, shopStatus] =
    await Promise.all([
      listCartShippingMethods(cart.id),
      listCartPaymentMethods(regionID),
      listComgatePaymentMethods({
        currencyCode: cart.currency_code,
        countryCode: cart.shipping_address?.country_code || countryCode,
        total: cart.total,
      }),
      getShopStatus(),
    ])

  if (!shippingMethods || !paymentMethods) {
    return null
  }

  const comgateMethods = paymentMethods.some((method) => isComgate(method.id))
    ? allComgateMethods
    : []

  /* Zvolená doprava se páruje s nabídkou tady: košík sám poskytovatele
     fulfilmentu nenese (viz checkout-form). */
  const chosenOptionIds = new Set(
    (cart.shipping_methods ?? [])
      .map((method) => method.shipping_option_id)
      .filter(Boolean)
  )

  /* Křehké zboží a zakázková výroba omezují dopravu stejně. */
  const restriction = deliveryRestrictionFor(
    cart as any,
    Boolean(productionMode?.has_made_to_order)
  )

  const chosenOption = shippingMethods.find((option) =>
    chosenOptionIds.has(option.id)
  )

  /* Dobírka: každý kus ji dovolí, doprava je Česká pošta, adresa je česká,
     v administraci je zapnutá a v košíku není zakázka. */
  const dobirkaPaused = shopStatus?.dobirka_enabled === false
  const dobirkaGoodsOk =
    !dobirkaPaused &&
    cartAllowsDobirka(cart as any) &&
    countryAllowsDobirka(cart as any, countryCode) &&
    !productionMode?.has_made_to_order
  const allowsDobirka =
    dobirkaGoodsOk &&
    deliveryCollectsDobirka(
      chosenOption,
      (chosenOption as any)?.service_zone?.fulfillment_set?.type === "pickup"
    )
  const dobirkaBlockedByPickupPoint =
    dobirkaGoodsOk && isBalikovnaOption(chosenOption)
  const dobirkaFeeCzk = allowsDobirka ? shopStatus?.dobirka_fee_czk ?? 0 : 0

  const hasPickupShipping = shippingMethods.some(
    (option) =>
      chosenOptionIds.has(option.id) &&
      (isPickupFulfillment((option as any).provider_id) ||
        (option as any).service_zone?.fulfillment_set?.type === "pickup")
  )

  /* Výrobní lhůty zakázek pro předsmluvní informace v Souhrnu. */
  const madeToOrderLines = ((cart.items ?? []) as any[]).filter(isMadeToOrderLine)
  const leadTimes = madeToOrderLines.length
    ? await listProductionLeadTimes(
        madeToOrderLines.map((item) => ({
          id: item.id,
          product_id: item.product_id,
          variant_id: item.variant_id,
          title: item.product_title ?? item.title,
        }))
      ).catch(() => [])
    : []

  return {
    shippingMethods,
    paymentMethods,
    comgateMethods,
    restriction,
    allowsDobirka,
    dobirkaBlockedByPickupPoint,
    dobirkaPaused: dobirkaPaused && !productionMode?.has_made_to_order,
    dobirkaFeeCzk,
    hasPickupShipping,
    vacationNotice: vacationSentence(shopStatus?.vacation) ?? null,
    companyPurchase: shopStatus?.company_purchase !== false,
    leadTimes,
    /* „Doprava od …" v souhrnu, dokud zákazník dopravu nevybral (§ 1820 OZ). */
    shippingFrom: !(cart.shipping_methods?.length ?? 0)
      ? shippingFromOptions(shippingMethods as any, cart as any)
      : null,
    packetaApiKey: process.env.NEXT_PUBLIC_PACKETA_API_KEY ?? null,
    packetaShippingMethodId:
      process.env.NEXT_PUBLIC_PACKETA_SHIPPING_METHOD_ID ?? null,
  }
}
