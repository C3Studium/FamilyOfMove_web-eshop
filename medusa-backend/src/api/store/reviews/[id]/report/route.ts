import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { handleReviewReport, ReviewReportSchema, withinReportLimit } from "../../../../../lib/review-moderation"

/**
 * POST /store/reviews/:id/report — „Nahlásit recenzi" (DSA čl. 16, právní brief G1).
 * Bez přihlášení: důvod a e-mail pro odpověď. Viz `lib/review-moderation.ts`.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const parsed = ReviewReportSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    res.status(400).json({ message: "Napište prosím důvod (aspoň pár slov) a e-mail, na který vám odpovíme." })
    return
  }
  if (parsed.data.website) {
    res.status(200).json({ received: true })
    return
  }
  if (!withinReportLimit(req.ip ?? parsed.data.email)) {
    res.status(429).json({ message: "Nahlášení přišlo několikrát po sobě. Zkuste to prosím později." })
    return
  }
  try {
    await handleReviewReport(req.scope, req.params.id, parsed.data)
    res.status(200).json({ received: true })
  } catch (error) {
    req.scope.resolve(ContainerRegistrationKeys.LOGGER).error(`[recenze] nahlášení se nepodařilo zpracovat: ${String(error)}`)
    res.status(500).json({ message: "Nahlášení se teď nepodařilo odeslat. Zkuste to prosím znovu." })
  }
}
