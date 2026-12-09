import type {
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import { updateReviewWorkflow } from "../../../../workflows/update-review"
import { z } from "@medusajs/framework/zod"

import { notifyReviewAuthors } from "../../../../lib/review-moderation"
import { PRODUCT_REVIEW_MODULE } from "../../../../modules/product-review"

export const PostAdminUpdateReviewsStatusSchema = z.object({
  ids: z.array(z.string()),
  status: z.enum(["čeká na schválení", "schváleno", "zamítnuto", "archivováno"]),
  /**
   * Důvod nepovolení / skrytí (DSA čl. 17, právní brief G3) — s ním autor
   * dostane e-mail s odůvodněním. Bez něj (vrácení, povolení) nic neodchází.
   */
  reason: z.string().trim().max(500).optional(),
})

export async function POST(
  req: MedusaRequest<z.infer<typeof PostAdminUpdateReviewsStatusSchema>>, 
  res: MedusaResponse
) {
  const { ids, status, reason } = req.validatedBody

  // Předchozí stav — „skryli" (byla vidět) vs „nezveřejnili" (čekala).
  const reviews = req.scope.resolve(PRODUCT_REVIEW_MODULE) as any
  const before = new Map<string, string>(
    ((await reviews.listReviews({ id: ids }).catch(() => [])) as any[]).map((r) => [r.id, r.status])
  )

  const { result } = await updateReviewWorkflow(req.scope).run({
    input: ids.map((id) => ({
      id,
      status
    }))
  })

  await notifyReviewAuthors(req.scope, ids, status, reason, before)

  res.json(result)
}
