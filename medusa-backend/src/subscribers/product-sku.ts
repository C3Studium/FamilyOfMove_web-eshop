import type { SubscriberArgs, SubscriberConfig } from "@medusajs/medusa"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { assignMissingSkus } from "../lib/product-sku"

/**
 * Zveřejněný výrobek bez kódu dostane SKU `ES-…` (právní brief C1/P7,
 * 29. 11. 2026 — identifikace výrobku podle GPSR). Koncept se nechá být;
 * kód dostane, až ho majitelka zveřejní. Stávající kódy se nepřepisují.
 * Celý katalog jednou doplní `scripts/assign-skus.ts`. Viz `lib/product-sku.ts`.
 */
export default async function assignSkuOnPublish({
  event,
  container,
}: SubscriberArgs<{ id: string } | { id: string }[]>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const ids = (Array.isArray(event.data) ? event.data : [event.data])
    .map((entry) => entry?.id)
    .filter((id): id is string => Boolean(id))
  if (!ids.length) return
  try {
    const plan = await assignMissingSkus(container, { productIds: ids, apply: true })
    if (plan.length) {
      logger.info(`[sku] doplněno ${plan.length} kódů: ${plan.map((row) => row.sku).join(", ")}`)
    }
  } catch (error) {
    // Kód výrobku nesmí shodit uložení produktu — doplní ho skript.
    logger.error(`[sku] kód výrobku se nepodařilo doplnit: ${String(error)}`)
  }
}

export const config: SubscriberConfig = {
  event: ["product.created", "product.updated"],
}
