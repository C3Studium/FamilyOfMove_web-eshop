import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { isRegionSalesDisabled, REGION_SALES_DISABLED_KEY } from "../lib/delivery-countries"

/**
 * Vypnout / zapnout prodej v regionu, BEZ mazání (právní brief A2, 29. 11. 2026).
 *
 * Region zůstane i se zeměmi, cenami a dopravou; jen dostane v metadatech
 * `sales_disabled` a obchod ho přestane nabízet (lib/delivery-countries.ts).
 *
 *   npx medusa exec ./src/scripts/region-sales.ts                  # stav všech regionů
 *   npx medusa exec ./src/scripts/region-sales.ts off eur          # nanečisto
 *   npx medusa exec ./src/scripts/region-sales.ts off eur apply    # vypnout region s měnou EUR
 *   npx medusa exec ./src/scripts/region-sales.ts on eur apply     # zapnout zpět (Slovensko)
 *
 * Region se vybírá podle měny, id nebo názvu. Argumenty bez pomlček —
 * `medusa exec` `--apply` odmítne (viz settle-service-lines.ts).
 */
export default async function regionSalesScript({ container, args = [] }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const regionModule = container.resolve(Modules.REGION)
  const [mode, target] = args.filter((a) => a !== "apply" && a !== "--apply")
  const apply = args.includes("apply") || args.includes("--apply")

  const regions = await regionModule.listRegions({}, { relations: ["countries"] })
  const state = (r: any) => (isRegionSalesDisabled(r) ? "VYPNUTO" : "prodává se")
  for (const r of regions as any[]) {
    logger.info(
      `[region-sales] ${r.id} „${r.name}" ${r.currency_code} [${(r.countries ?? []).map((c: any) => c.iso_2).join(",")}] — ${state(r)}`
    )
  }
  if (!mode) return
  if (mode !== "on" && mode !== "off") {
    logger.error(`[region-sales] první argument je „on" nebo „off", ne „${mode}"`)
    return
  }
  const key = String(target ?? "").toLowerCase()
  const matches = (regions as any[]).filter(
    (r) => r.id.toLowerCase() === key || r.currency_code.toLowerCase() === key || r.name.toLowerCase() === key
  )
  if (matches.length !== 1) {
    logger.error(`[region-sales] „${target}" neodpovídá právě jednomu regionu (${matches.length}) — nic se nemění`)
    return
  }
  const region = matches[0]
  if (region.currency_code.toLowerCase() === "czk" && mode === "off") {
    logger.error("[region-sales] český region se vypnout nedá — obchod by neprodával nikde")
    return
  }
  const next = { ...(region.metadata ?? {}), [REGION_SALES_DISABLED_KEY]: mode === "off" }
  logger.info(`[region-sales] ${region.name}: ${state(region)} → ${mode === "off" ? "VYPNUTO" : "prodává se"}${apply ? "" : " (nanečisto — přidej „apply“)"}`)
  if (apply) {
    await regionModule.updateRegions(region.id, { metadata: next })
    logger.info("[region-sales] uloženo; obchod to uvidí do 30 s (paměť regionů v backendu) a storefront do hodiny (paměť middlewaru), po nasazení hned")
  }
}
