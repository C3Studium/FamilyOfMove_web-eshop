/**
 * Mazání podle lhůt ze Zásad ochrany osobních údajů (právní brief F2, 29. 11. 2026).
 * „Lhůta v textu bez mazání v kódu je porušení vlastních zásad." Zásady říkají:
 *
 * - provozní deník `activity_event` (cesty a přečištěná těla požadavků) **30 dní**
 *   (vývojář 29. 11.: ponechat 30 dní a uvést je v zásadách);
 * - poptávky zakázek **1 rok** od poslední zprávy, nevznikne-li zakázka;
 * - účet nepoužívaný **3 roky** můžeme **po upozornění** zrušit;
 * - hlídání dostupnosti do odeslání upozornění, nejdéle **1 rok**;
 * - nepovolená / skrytá recenze **1 rok** od skrytí;
 * - záznamy o volbě v liště cookies **3 roky**;
 * - zásilky mimo e-shop (stránka Štítky) a e-mail o nich **13 měsíců**;
 * - oznámení o odstoupení, která nešla spárovat, a nahlášení recenzí **3 roky**
 *   (promlčecí lhůta spotřebitelských nároků).
 * (Lhůty schválil vývojář 29. 11., zapsané v novém znění zásad.)
 *
 * Plán je tady (čisté funkce, testy `__tests__/privacy-retention.unit.spec.ts`),
 * zápis dělá job `jobs/privacy-retention.ts`.
 */

const DAY = 24 * 60 * 60 * 1000

export const LOG_RETENTION_DAYS = 30
export const RESTOCK_RETENTION_DAYS = 365
export const HIDDEN_REVIEW_RETENTION_DAYS = 365
export const CONSENT_RECORD_RETENTION_DAYS = 3 * 365
export const STATEMENT_RETENTION_DAYS = 3 * 365
/** Štítky bez objednávky i e-mail příjemci: 13 měsíců — tak dlouho drží podací číslo Česká pošta. */
export const SHIPPING_LABEL_RETENTION_DAYS = 396
export const SHIPPING_LABEL_KEY_PREFIX = "shipping-label:"
/** Notifikace s oznámeními a nahlášeními (zvonek, e-mail majitelce, potvrzení odesílateli). */
export const STATEMENT_KEY_PREFIXES = [
  "mn:withdrawal-manual:",
  "withdrawal-received:",
  "mn:review-report:",
  "review-report-received:",
] as const
export const INQUIRY_RETENTION_DAYS = 365
export const ACCOUNT_INACTIVE_DAYS = 3 * 365
/** Kolik dní po upozornění se nepoužívaný účet zruší (zásady lhůtu neuvádějí — rozhodnutí 29. 11.). */
export const ACCOUNT_NOTICE_DAYS = 30

const time = (value: unknown): number => {
  const parsed = value ? new Date(value as string).getTime() : NaN
  return Number.isNaN(parsed) ? 0 : parsed
}

export const INQUIRY_KEY_PREFIX = "mn:commission-inquiry:"

/** Otisky poptávek k smazání: starší než rok a bez objednávky (= nevznikla zakázka). */
export const inquiryDigestsToPurge = (
  rows: Array<{ idempotency_key?: string | null; updated_at?: unknown; created_at?: unknown; data?: any }>,
  now: Date
): string[] => {
  const limit = now.getTime() - INQUIRY_RETENTION_DAYS * DAY
  const digests: string[] = []
  for (const row of rows) {
    const key = String(row.idempotency_key ?? "")
    if (!key.startsWith(INQUIRY_KEY_PREFIX)) continue
    if (row.data?.inquiry_order) continue
    const last = Math.max(time(row.updated_at), time(row.created_at))
    if (!last || last >= limit) continue
    const digest = key.slice(INQUIRY_KEY_PREFIX.length).split(":")[0]
    if (digest && !digests.includes(digest)) digests.push(digest)
  }
  return digests
}

type AccountRow = {
  id: string
  created_at?: unknown
  metadata?: Record<string, unknown> | null
  /** Datum poslední objednávky zákazníka, nebo null. */
  last_order_at?: unknown
}

/** Poslední použití účtu: založení, návštěva účtu (`last_seen_at`), objednávka. */
const lastUseOf = (row: AccountRow) =>
  Math.max(time(row.created_at), time(row.metadata?.last_seen_at), time(row.last_order_at))

export const inactiveAccountPlan = (rows: AccountRow[], now: Date) => {
  const plan = { notify: [] as string[], remove: [] as string[], clear: [] as string[] }
  const inactiveSince = now.getTime() - ACCOUNT_INACTIVE_DAYS * DAY
  for (const row of rows) {
    const lastUse = lastUseOf(row)
    const noticeAt = time(row.metadata?.inactive_notice_at)
    if (noticeAt) {
      if (lastUse > noticeAt) plan.clear.push(row.id)
      else if (now.getTime() - noticeAt > ACCOUNT_NOTICE_DAYS * DAY) plan.remove.push(row.id)
      continue
    }
    if (lastUse && lastUse < inactiveSince) plan.notify.push(row.id)
  }
  return plan
}
