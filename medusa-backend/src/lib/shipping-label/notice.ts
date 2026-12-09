import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { sendCustomerEmail } from "../customer-email"
import { SHIPPING_LABEL_KEY_PREFIX } from "../privacy-retention"
import { castkaNaStitku, pscSMezerou } from "./blank-layout"
import type { ShippingLabelInput } from "./input"

/** Kam zásilka jde, jedním řádkem do e-mailu. */
export const popisDoruceni = (input: Pick<ShippingLabelInput, "service" | "recipient" | "point">): string => {
  if (input.service === "NB") {
    return [`Balíkovna ${input.point?.name ?? ""}`.trim(), input.point?.address ?? ""].filter(Boolean).join(", ")
  }
  const { street, postal_code, city } = input.recipient
  return [street, [pscSMezerou(postal_code), city].filter(Boolean).join(" ")].filter(Boolean).join(", ")
}

/**
 * E-mail příjemci po zapsání zásilky: číslo zásilky + informace o osobních
 * údajích (čl. 13 a 14 GDPR). Nikdy nevyhodí — zásilka už u pošty je a štítek
 * se musí vrátit, i když e-mail neodejde.
 */
export const sendParcelNotice = async (
  container: MedusaContainer,
  label: { id: string; parcel_codes: string[] },
  input: ShippingLabelInput
): Promise<boolean> => {
  const to = input.recipient.email.trim()
  if (!to) return false
  try {
    return await sendCustomerEmail(container, {
      template: "parcel-registered",
      to,
      key: `${SHIPPING_LABEL_KEY_PREFIX}${label.id}`,
      locale: "cs",
      data: {
        customerName: input.recipient.name || null,
        parcelCodes: label.parcel_codes,
        deliveryTo: popisDoruceni(input),
        codAmount: input.cod_amount ? `${castkaNaStitku(input.cod_amount)} Kč` : null,
      },
    })
  } catch (error) {
    container
      .resolve(ContainerRegistrationKeys.LOGGER)
      .warn(`[štítky] ${label.id}: e-mail příjemci neodešel — ${(error as Error)?.message ?? error}`)
    return false
  }
}
