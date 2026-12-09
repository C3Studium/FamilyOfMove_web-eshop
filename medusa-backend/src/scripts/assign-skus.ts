import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { assignMissingSkus } from "../lib/product-sku"

/**
 * Doplní kód výrobku (SKU `ES-…`) všem zveřejněným výrobkům, které ho nemají
 * (právní brief C1/P7, 29. 11. 2026). Stávající kódy nemění.
 *
 *   npx medusa exec ./src/scripts/assign-skus.ts          # nanečisto — vypíše plán
 *   npx medusa exec ./src/scripts/assign-skus.ts apply    # zapíše
 *
 * Bez pomlček (`apply`) — `medusa exec` `--apply` odmítne.
 */
export default async function assignSkusScript({ container, args = [] }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const apply = args.includes("apply") || args.includes("--apply")
  const plan = await assignMissingSkus(container, { apply })
  for (const row of plan.slice(0, 15)) logger.info(`[sku] ${row.productId} ${row.variantId} → ${row.sku}`)
  if (plan.length > 15) logger.info(`[sku] … a dalších ${plan.length - 15}`)
  logger.info(`[sku] ${plan.length} variant bez kódu${apply ? " — zapsáno" : " (nanečisto, přidej „apply“)"}`)
}
