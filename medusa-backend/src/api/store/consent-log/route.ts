import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { consentRecordFrom } from "../../../lib/consent-log"
import { CONSENT_LOG_MODULE } from "../../../modules/consent-log"
import type ConsentLogModuleService from "../../../modules/consent-log/service"

/**
 * POST /store/consent-log — záznam o volbě v liště cookies (právní brief E5).
 * Volá ho storefront po každé volbě; selhání nic nerozbije (volba platí
 * z cookie), jen se zapíše do logu. Viz `lib/consent-log.ts`.
 */
const WINDOW_MS = 60 * 60 * 1000
const LIMIT = 30
const recent = new Map<string, number[]>()

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const record = consentRecordFrom(req.body)
  if (!record) {
    res.status(400).json({ message: "Neplatný záznam o souhlasu." })
    return
  }
  const now = Date.now()
  const key = req.ip ?? record.consent_id
  const hits = (recent.get(key) ?? []).filter((stamp) => now - stamp < WINDOW_MS)
  if (hits.length >= LIMIT) {
    res.status(429).json({ message: "Příliš mnoho záznamů." })
    return
  }
  hits.push(now)
  recent.set(key, hits)
  try {
    const service = req.scope.resolve<ConsentLogModuleService>(CONSENT_LOG_MODULE)
    await service.createConsentRecords(record)
    res.status(204).send()
  } catch (error) {
    req.scope
      .resolve(ContainerRegistrationKeys.LOGGER)
      .warn(`[souhlas] záznam o volbě se nepodařilo uložit: ${String(error)}`)
    res.status(503).json({ message: "Záznam se teď nepodařilo uložit." })
  }
}
