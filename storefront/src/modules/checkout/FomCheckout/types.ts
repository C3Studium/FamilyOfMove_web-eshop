import type { HttpTypes } from "@medusajs/types"

import type { ProductionLeadTime } from "@lib/util/commission"
import type { ComgatePaymentMethod } from "@lib/util/comgate"
import type { DeliveryRestriction } from "@lib/util/fragile"
import type { ShippingFrom } from "@modules/cart/shipping-from"

/** Co pokladna potřebuje ze serveru (`data.ts` → klient). Jen prostá data. */
export type CheckoutData = {
  shippingMethods: HttpTypes.StoreCartShippingOption[]
  paymentMethods: { id: string; is_enabled?: boolean }[]
  comgateMethods: ComgatePaymentMethod[]
  restriction: DeliveryRestriction
  allowsDobirka: boolean
  dobirkaBlockedByPickupPoint: boolean
  dobirkaPaused: boolean
  dobirkaFeeCzk: number
  hasPickupShipping: boolean
  vacationNotice: string | null
  companyPurchase: boolean
  leadTimes: ProductionLeadTime[]
  shippingFrom: ShippingFrom | null
  packetaApiKey: string | null
  packetaShippingMethodId: string | null
}

/**
 * Kroky pokladny v adrese (`?step=`) — beze změny proti staré pokladně, ať
 * fungují uložené odkazy, e-maily i návraty z platební brány.
 *
 * address → 02 Kontakt, delivery (+ brief u zakázky) → 03 Doručení,
 * payment → 04 Platba, review → 05 Souhrn. `note` (stará samostatná
 * poznámka) se přesměruje na platbu — poznámka je teď v Souhrnu.
 */
export type UrlStep = "address" | "delivery" | "brief" | "payment" | "review"
