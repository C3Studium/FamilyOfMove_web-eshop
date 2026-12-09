import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError } from "@medusajs/framework/utils"

import { BlankLabelSchema, generateBlankLabelPdf, nazevPrazdneho } from "../../../../lib/shipping-label/blank-pdf"
import { postCodeOf, senderOf } from "../../../../lib/shipping-label/sender"

/**
 * Prázdný štítek České pošty (30. 11. 2026): vlastnosti balíku na stejném
 * štítku jako u objednávky, bez adresáta a bez čárového kódu.
 *
 * Nic se neukládá a poště se nic neposílá: POST vrátí PDF a tím to končí.
 */
export const POST = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const parsed = BlankLabelSchema.safeParse(req.body ?? {})
  if (parsed.success === false) {
    const messages = [...new Set(parsed.error.issues.map((issue) => issue.message))]
    throw new MedusaError(MedusaError.Types.INVALID_DATA, messages.join(" "))
  }
  const input = parsed.data
  const pdf = await generateBlankLabelPdf({
    service: input.service,
    sender: await senderOf(req.scope),
    recipient: null,
    postCode: postCodeOf(),
    parcels: input.parcels.map((p) => ({ size: p.size ?? null, weight_kg: p.weight_kg ?? null })),
    fragile: input.fragile,
  })
  res.json({ filename: nazevPrazdneho(input), pdf_base64: Buffer.from(pdf).toString("base64") })
}
