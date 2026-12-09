import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { loadPoints, searchPoints } from "../../../../lib/balikovna-points"

/**
 * Hledání výdejního místa Balíkovny (stránka Štítky). Když pošta seznam
 * nevydá, vrátí `unavailable` — stránka nabídne mapu pošty.
 */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const q = String(req.query.q ?? "").slice(0, 80)
  try {
    res.json({ points: searchPoints(await loadPoints(), q), unavailable: false })
  } catch (error) {
    const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
    logger.warn(`[štítky] seznam Balíkoven: ${(error as Error)?.message ?? error}`)
    res.json({ points: [], unavailable: true })
  }
}
