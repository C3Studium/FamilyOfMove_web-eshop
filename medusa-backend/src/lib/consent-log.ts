/**
 * Záznam o volbě v liště cookies (právní brief E5, 29. 11. 2026; čl. 7 odst. 1
 * GDPR — správce musí souhlas umět doložit). Storefront po každé volbě
 * (`lib/util/cookie-consent.ts` › `saveConsent`) pošle `POST /store/consent-log`.
 *
 * Ukládá se jen to, co návštěvník zvolil: náhodný `consent_id` (leží i v jeho
 * cookie), verze lišty, tři kategorie a čas. Žádná IP, prohlížeč ani e-mail.
 */

export type ConsentRecordInput = {
  consent_id: string
  version: number
  preferences: boolean
  analytics: boolean
  marketing: boolean
  decided_at: Date
}

const ID = /^[A-Za-z0-9-]{8,64}$/
/** Čas z prohlížeče beru, jen když je věrohodný — jinak serverový. */
const SKEW_MS = 10 * 60 * 1000

export const consentRecordFrom = (body: unknown, now: Date = new Date()): ConsentRecordInput | null => {
  const raw = (body ?? {}) as Record<string, unknown>
  const id = typeof raw.consent_id === "string" ? raw.consent_id.trim() : ""
  if (!ID.test(id)) return null
  const version = Number(raw.version)
  if (!Number.isInteger(version) || version < 1 || version > 1000) return null
  const flags = ["preferences", "analytics", "marketing"] as const
  if (!flags.every((key) => typeof raw[key] === "boolean")) return null
  const claimed = typeof raw.decided_at === "string" ? new Date(raw.decided_at) : null
  const plausible =
    claimed && !Number.isNaN(claimed.getTime()) && Math.abs(claimed.getTime() - now.getTime()) <= SKEW_MS
  return {
    consent_id: id,
    version,
    preferences: raw.preferences as boolean,
    analytics: raw.analytics as boolean,
    marketing: raw.marketing as boolean,
    decided_at: plausible ? (claimed as Date) : now,
  }
}
