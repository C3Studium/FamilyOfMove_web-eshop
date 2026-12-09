import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { enabledDeliveryCountries, isRegionSalesDisabled } from "../lib/delivery-countries"

/**
 * Zavře rozpracované košíky ve vypnutém regionu nebo s doručením mimo zapnuté
 * země (právní brief A8, 29. 11. 2026). Dokončit by nešly (lib/delivery-countries),
 * ale připomínka opuštěného košíku by zákazníka poslala do části obchodu, která
 * je vypnutá. Košík se jen měkce smaže (deleted_at) — nic se nepřepisuje.
 *
 *   npx medusa exec ./src/scripts/close-foreign-carts.ts          # nanečisto
 *   npx medusa exec ./src/scripts/close-foreign-carts.ts apply
 *
 * Spouštět AŽ po vypnutí regionu (region-sales.ts off eur apply).
 */
export default async function closeForeignCarts({ container, args = [] }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const apply = args.includes("apply") || args.includes("--apply")

  const { data: regions } = await query.graph({ entity: "region", fields: ["id", "metadata", "countries.iso_2"] })
  const countries = enabledDeliveryCountries(regions as any[])
  const disabled = (regions as any[]).filter(isRegionSalesDisabled).map((region) => region.id)

  const carts = await knex("cart as c")
    .leftJoin("cart_address as a", "a.id", "c.shipping_address_id")
    .whereNull("c.completed_at")
    .whereNull("c.deleted_at")
    .select("c.id", "c.region_id", "c.currency_code", "a.country_code")
  const foreign = (carts as any[]).filter(
    (cart) =>
      disabled.includes(cart.region_id) ||
      (cart.country_code && !countries.has(String(cart.country_code).toLowerCase()))
  )
  for (const cart of foreign) {
    logger.info(`[košíky] ${cart.id} ${cart.currency_code} ${cart.country_code ?? "-"}${apply ? " → zavřeno" : ""}`)
  }
  if (apply && foreign.length) {
    await container.resolve(Modules.CART).softDeleteCarts(foreign.map((cart) => cart.id))
  }
  logger.info(`[košíky] ${foreign.length} košíků mimo zapnuté regiony${apply ? " zavřeno" : " (nanečisto, přidej „apply“)"}`)
}
