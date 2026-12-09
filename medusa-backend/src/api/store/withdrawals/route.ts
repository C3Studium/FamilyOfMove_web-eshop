import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import {
  handlePublicWithdrawal,
  PublicWithdrawalSchema,
  withinWithdrawalLimit,
} from "../../../lib/claims/public-withdrawal"

/**
 * POST /store/withdrawals — veřejný formulář odstoupení od smlouvy (§ 1830a OZ,
 * právní brief D1). Jméno, číslo objednávky, e-mail (+ nepovinná poznámka).
 *
 * Odpověď je pro každý výsledek stejná (`received` + čas přijetí) — nesmí
 * prozradit, jestli číslo objednávky a e-mail k sobě patří. Co se s oznámením
 * stalo, říká zákazníkovi až potvrzení na jeho e-mail. Viz `lib/claims/public-withdrawal.ts`.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const parsed = PublicWithdrawalSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    res.status(400).json({
      message: "Vyplňte prosím jméno, číslo objednávky a e-mail, na který vám pošleme potvrzení.",
    })
    return
  }
  const input = parsed.data
  if (input.website) {
    res.status(200).json({ received: true })
    return
  }
  if (!withinWithdrawalLimit(input.email, req.ip ?? null)) {
    res.status(429).json({
      message: "Oznámení přišlo několikrát krátce po sobě. Pokud jste potvrzení nedostali, napište nám prosím e-mailem.",
    })
    return
  }
  try {
    const result = await handlePublicWithdrawal(req.scope, input)
    res.status(200).json({
      received: true,
      submitted_at: result.submittedAt.toISOString(),
      submitted_at_text: result.submittedText,
    })
  } catch (error) {
    req.scope
      .resolve(ContainerRegistrationKeys.LOGGER)
      .error(`[odstoupení] veřejné oznámení se nepodařilo zpracovat: ${String(error)}`)
    res.status(500).json({
      message: "Oznámení se teď nepodařilo odeslat. Zkuste to prosím znovu, nebo nám ho pošlete e-mailem.",
    })
  }
}
