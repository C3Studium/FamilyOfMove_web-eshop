import { Module } from "@medusajs/framework/utils"
import ConsentLogModuleService from "./service"

/**
 * Záznam o každé volbě v liště cookies (právní brief E5, 29. 11. 2026) — aby šlo
 * souhlas doložit. Viz `api/store/consent-log/route.ts`.
 */
export const CONSENT_LOG_MODULE = "consentLog"

export default Module(CONSENT_LOG_MODULE, {
  service: ConsentLogModuleService,
})
