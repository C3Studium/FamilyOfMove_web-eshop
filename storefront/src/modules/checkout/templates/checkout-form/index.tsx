import { listCartShippingMethods } from "@lib/data/fulfillment"
import { listProductionLeadTimes } from "@lib/data/cart"
import { isMadeToOrderLine } from "@lib/util/commission"
import { maBezneZbozi } from "@lib/util/checkout-steps"
import {
  listCartPaymentMethods,
  listComgatePaymentMethods,
} from "@lib/data/payment"
import { isComgate, isPickupFulfillment } from "@lib/constants"
import { deliveryRestrictionFor } from "@lib/util/fragile"
import {
  cartAllowsDobirka,
  countryAllowsDobirka,
  deliveryCollectsDobirka,
} from "@lib/util/dobirka"
import { HttpTypes } from "@medusajs/types"
import Addresses from "@modules/checkout/components/addresses"
import Payment from "@modules/checkout/components/payment"
import Review from "@modules/checkout/components/review"
import Shipping from "@modules/checkout/components/shipping"
import CheckoutStepBubbles from "@modules/checkout/components/step-bubbles"
import CheckoutSteps from "@modules/checkout/components/stepper"
import CheckoutBriefStep from "@modules/checkout/components/brief-step"
import CheckoutNoteStep from "@modules/checkout/components/note-step"
import type { ProductionPaymentMode } from "@lib/util/made-to-order"
import { getShopStatus } from "@lib/data/shop-status"
import { vacationSentence } from "@lib/util/vacation"
import { isBalikovnaOption } from "@lib/util/balikovna"
import styles from "./style.module.scss"
import CheckoutStatus from "@modules/checkout/components/checkout-status"

export default async function CheckoutForm({
  cart,
  customer,
  countryCode,
  productionMode,
}: {
  cart: HttpTypes.StoreCart | null
  customer: HttpTypes.StoreCustomer | null
  countryCode: string
  /** Z `page.tsx` — jeden `no-store` fetch sdílený formulářem i souhrnem. */
  productionMode?: ProductionPaymentMode | null
}) {
  if (!cart) {
    return null
  }

  const regionID = cart.region?.id ?? ""

  // Všechno najednou místo jednoho po druhém (15. 11. 2026): metody ComGate
  // se načítají rovnou, i když se pak nepoužijí — je to nejpomalejší dotaz.
  const [shippingMethods, paymentMethods, allComgateMethods] = await Promise.all([
    listCartShippingMethods(cart.id),
    listCartPaymentMethods(regionID),
    listComgatePaymentMethods({
      currencyCode: cart.currency_code,
      countryCode: cart.shipping_address?.country_code || countryCode,
      total: cart.total,
    }),
  ])

  if (!shippingMethods || !paymentMethods) {
    return null
  }

  const comgateMethods = paymentMethods.some((method) => isComgate(method.id))
    ? allComgateMethods
    : []

  /*
   * Whether the chosen delivery is Osobní odběr, decided here rather than in the payment
   * step. The cart's own shipping_methods carry no fulfilment provider — the store cart is
   * not fetched with that relation — so reading it there always said "no", and „Zaplatíte
   * při vyzvednutí" was filtered out of the payment list even when collection was the
   * chosen delivery. The full option list is already in hand on this side; match on it.
   */
  const chosenOptionIds = new Set(
    (cart.shipping_methods ?? [])
      .map((method) => method.shipping_option_id)
      .filter(Boolean)
  )
  /*
   * Zakázková výroba restricts delivery to fragile carriage or collection. Either signal
   * counts — the catalogue category, or an enabled production profile — because today only
   * the first is set on any product and only the second drives the deposit.
   */
  /*
   * Fragile and zakázková výroba restrict delivery the same way, so they are decided
   * together — what differs is only the sentence the customer reads. Fragile wins when both
   * apply: it is the physical fact about the parcel.
   */
  const deliveryRestriction = deliveryRestrictionFor(
    cart as any,
    Boolean(productionMode?.has_made_to_order)
  )

  /*
   * Dobírka needs all three to hold: every piece allows it, the chosen delivery is a Česká
   * pošta carriage, and the address is Czech. Decided here for the same reason pickup is —
   * only this side can see the shipping option behind the cart's chosen method.
   */
  const chosenOption = shippingMethods.find((option) =>
    chosenOptionIds.has(option.id)
  )
  /*
   * Doběrečné (částka u dlaždice) a vypínač dobírky — obojí z nastavení
   * v adminu. Vypnutá dobírka (`dobirka_enabled: false`) se nenabídne vůbec
   * a zákazník v platbě uvidí proč (`dobirkaPaused`).
   */
  const shopStatus = await getShopStatus()
  const dobirkaPaused = shopStatus?.dobirka_enabled === false
  // Zakázka (i jen s profilem výroby, bez kategorie) dobírku nemá.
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
  /*
   * Balíkovna: dobírka na žádné výdejní místo (jen na adresu, viz
   * `deliveryCollectsDobirka`). Když by ji zboží i země jinak dovolily,
   * zákazník se v platbě dozví proč chybí (`dobirkaBlockedByPickupPoint`).
   */
  const dobirkaBlockedByPickupPoint = dobirkaGoodsOk && isBalikovnaOption(chosenOption)

  /*
   * Doběrečné — the amount shown next to the dobírka tile, fetched rather
   * than hardcoded: the owner edits it in the admin. Display only; the fee
   * line itself is added server-side when the payment session is created.
   */
  const dobirkaFeeCzk = allowsDobirka ? shopStatus?.dobirka_fee_czk ?? 0 : 0
  /* Dovolená v pokladně jen informuje — platbu neblokuje (14. 10. 2026). */
  const vacationNotice = vacationSentence(shopStatus?.vacation)

  const hasPickupShipping = shippingMethods.some(
    (option) =>
      chosenOptionIds.has(option.id) &&
      (isPickupFulfillment((option as any).provider_id) ||
        (option as any).service_zone?.fulfillment_set?.type === "pickup")
  )

  /* Výrobní lhůty zakázek pro předsmluvní souhrn v Přehledu — z profilu
     výroby produktu (týž údaj, co ukazuje stránka produktu). */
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

  /* Zakázka v košíku přidává krok „Zadání" mezi doručení a platbu. */
  const maZakazku = ((cart?.items ?? []) as any[]).some(isMadeToOrderLine)

  return (
    <div className={styles.root}>
      {/* Kde v pokladně jste — očíslovaná cesta nahoře, na všech šířkách.
          Od 8. 11. 2026 nese pořadí sama, protože kroky už pod sebou
          nestojí: vidět je vždycky jen ten, který je na řadě. */}
      <CheckoutStepBubbles items={cart?.items} />
      <CheckoutStatus customerEmail={customer?.email ?? null} vacationNotice={vacationNotice} />
      <CheckoutSteps
        address={
      <Addresses
        cart={cart}
        customer={customer}
        countryCode={countryCode}
        /* Vypnuté v administraci schová políčko „Nakupuji na firmu"; chybějící
           pole (starší backend) znamená zapnuto. */
        companyPurchase={shopStatus?.company_purchase !== false}
      />
        }
        delivery={
      <Shipping
        cart={cart}
        availableShippingMethods={shippingMethods}
        packetaApiKey={process.env.NEXT_PUBLIC_PACKETA_API_KEY}
        packetaShippingMethodId={
          process.env.NEXT_PUBLIC_PACKETA_SHIPPING_METHOD_ID
        }
        restriction={deliveryRestriction}
      />
        }
        /* Zadání zakázky (povinné) a nepovinná poznámka k běžnému zboží —
           obojí, je-li v košíku obojí (lib/util/checkout-steps, 19. 11. 2026). */
        brief={maZakazku ? <CheckoutBriefStep cart={cart} /> : undefined}
        note={maBezneZbozi(cart?.items) || !maZakazku ? <CheckoutNoteStep cart={cart} /> : undefined}
        payment={
      <Payment
        cart={cart}
        availablePaymentMethods={paymentMethods}
        comgateMethods={comgateMethods}
        hasPickupShipping={hasPickupShipping}
        allowsDobirka={allowsDobirka}
        dobirkaBlockedByPickupPoint={dobirkaBlockedByPickupPoint}
        dobirkaPaused={dobirkaPaused && !productionMode?.has_made_to_order}
        dobirkaFeeCzk={dobirkaFeeCzk}
        productionMode={productionMode}
      />
        }
        review={
      <Review
        cart={cart}
        countryCode={countryCode}
        productionMode={productionMode}
        vacationNotice={vacationNotice}
        comgateMethods={comgateMethods}
        leadTimes={leadTimes}
      />
        }
      />
    </div>
  )
}
