import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { eraseCustomerAccount } from "../lib/customer-erasure"
import { sendCustomerEmail } from "../lib/customer-email"
import { customerLocaleOf } from "../lib/customer-locale"
import { formatEmailDate } from "../lib/email-locale"
import {
  ACCOUNT_NOTICE_DAYS,
  CONSENT_RECORD_RETENTION_DAYS,
  HIDDEN_REVIEW_RETENTION_DAYS,
  inactiveAccountPlan,
  INQUIRY_KEY_PREFIX,
  inquiryDigestsToPurge,
  LOG_RETENTION_DAYS,
  RESTOCK_RETENTION_DAYS,
  SHIPPING_LABEL_KEY_PREFIX,
  SHIPPING_LABEL_RETENTION_DAYS,
  STATEMENT_KEY_PREFIXES,
  STATEMENT_RETENTION_DAYS,
} from "../lib/privacy-retention"
import { sUlohou } from "../lib/provozni-hlidka/uloha"
import { storefrontBase } from "../lib/storefront-url"

/**
 * Mazání podle lhůt ze Zásad ochrany osobních údajů (právní brief F2,
 * 29. 11. 2026) — plán a lhůty v `lib/privacy-retention.ts`.
 *
 * 1. Provozní deník (`activity_event`) starší než 30 dní.
 * 2. Poptávky zakázek starší než rok, ze kterých nevznikla objednávka — položka
 *    zvonku i e-maily k ní (majitelce i potvrzení zákazníkovi) v tabulce notifikací.
 * 3. Nepoužívané účty: po 3 letech upozornění e-mailem, po dalších 30 dnech
 *    výmaz účtu (stejně jako když ho zruší zákazník sám, lib/customer-erasure), pokud se mezitím
 *    nevrátil. Doklady k objednávkám zůstávají — ty ukládá zákon.
 */
const DAY = 24 * 60 * 60 * 1000

async function privacyRetention(container: MedusaContainer) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
  const now = new Date()
  const result = { logs: 0, inquiries: 0, notified: 0, removed: 0, cleared: 0, restock: 0, reviews: 0, consents: 0, statements: 0, labels: 0 }
  const before = (days: number) => new Date(now.getTime() - days * DAY)

  // 1 — provozní deník
  result.logs = Number(
    await knex("activity_event").where("created_at", "<", new Date(now.getTime() - LOG_RETENTION_DAYS * DAY)).delete()
  )

  // 2 — poptávky bez zakázky po roce
  const inquiryRows = await knex("notification")
    .where("idempotency_key", "like", `${INQUIRY_KEY_PREFIX}%`)
    .andWhere("channel", "feed")
    .select("idempotency_key", "created_at", "updated_at", "data")
  for (const digest of inquiryDigestsToPurge(inquiryRows, now)) {
    result.inquiries += Number(
      await knex("notification")
        .where("idempotency_key", "like", `${INQUIRY_KEY_PREFIX}${digest}%`)
        .orWhere("idempotency_key", "like", `commission-inquiry:${digest}%`)
        .delete()
    )
  }

  // 2b — hlídání dostupnosti nejdéle rok (po odeslání upozornění se maže samo)
  result.restock = Number(await knex("restock_subscription").where("created_at", "<", before(RESTOCK_RETENTION_DAYS)).delete())
  // 2c — nepovolené / skryté recenze rok od skrytí
  result.reviews = Number(
    await knex("review")
      .whereIn("status", ["zamítnuto", "archivováno"])
      .andWhere("updated_at", "<", before(HIDDEN_REVIEW_RETENTION_DAYS))
      .delete()
  )
  // 2d — záznamy o volbě v liště cookies 3 roky
  result.consents = Number(await knex("consent_record").where("decided_at", "<", before(CONSENT_RECORD_RETENTION_DAYS)).delete())
  // 2e — nespárovaná oznámení o odstoupení a nahlášení recenzí 3 roky
  for (const prefix of STATEMENT_KEY_PREFIXES) {
    result.statements += Number(
      await knex("notification")
        .where("idempotency_key", "like", `${prefix}%`)
        .andWhere("created_at", "<", before(STATEMENT_RETENTION_DAYS))
        .delete()
    )
  }

  // 2f — štítky bez objednávky (jméno a adresa příjemce) a e-mail o nich 13 měsíců
  result.labels = Number(await knex("shipping_label").where("created_at", "<", before(SHIPPING_LABEL_RETENTION_DAYS)).delete())
  await knex("notification")
    .where("idempotency_key", "like", `${SHIPPING_LABEL_KEY_PREFIX}%`)
    .andWhere("created_at", "<", before(SHIPPING_LABEL_RETENTION_DAYS))
    .delete()

  // 3 — nepoužívané účty
  const customerModule = container.resolve(Modules.CUSTOMER)
  const accounts = await knex("customer as c")
    .whereNull("c.deleted_at")
    .andWhere("c.has_account", true)
    .select(
      "c.id",
      "c.email",
      "c.first_name",
      "c.created_at",
      "c.metadata",
      knex.raw(`(select max(o.created_at) from "order" o where o.customer_id = c.id and o.deleted_at is null) as last_order_at`)
    )
  const plan = inactiveAccountPlan(accounts, now)
  const byId = new Map(accounts.map((row: any) => [row.id, row]))
  const accountLink = `${storefrontBase()}/cz/account`

  for (const id of plan.clear) {
    const row: any = byId.get(id)
    const { inactive_notice_at: _drop, ...metadata } = row?.metadata ?? {}
    await customerModule.updateCustomers(id, { metadata: { ...metadata, inactive_notice_at: null } })
    result.cleared++
  }

  for (const id of plan.notify) {
    const row: any = byId.get(id)
    if (!row?.email) continue
    const locale = customerLocaleOf(row) ?? "cs"
    const deletionDate = formatEmailDate(new Date(now.getTime() + ACCOUNT_NOTICE_DAYS * DAY), locale)
    const sent = await sendCustomerEmail(container, {
      template: "account-inactive",
      to: row.email,
      key: `account-inactive:${id}:${now.toISOString().slice(0, 10)}`,
      locale,
      data: { customerName: row.first_name || "", deletionDate, accountLink },
    })
    if (sent) {
      await customerModule.updateCustomers(id, { metadata: { ...(row.metadata ?? {}), inactive_notice_at: now.toISOString() } })
      result.notified++
    }
  }

  for (const id of plan.remove) {
    const row: any = byId.get(id)
    await eraseCustomerAccount(container, id)
    result.removed++
    if (row?.email) {
      const locale = customerLocaleOf(row) ?? "cs"
      await sendCustomerEmail(container, {
        template: "account-deleted",
        to: row.email,
        key: `account-deleted:${id}:${now.toISOString().slice(0, 10)}`,
        locale,
        data: { customerName: row.first_name || "", email: row.email, deletionDate: formatEmailDate(now, locale) },
      }).catch(() => undefined)
    }
  }

  logger.info(
    `[lhůty] deník −${result.logs}, poptávky −${result.inquiries}, hlídání −${result.restock}, recenze −${result.reviews}, souhlasy −${result.consents}, oznámení −${result.statements}, štítky −${result.labels}, účty: upozorněno ${result.notified}, zrušeno ${result.removed}, vráceno ${result.cleared}`
  )
  return result
}

/* Běh i pád úlohy jde do provozního deníku (pád navíc do souhrnu chyb). */
export default sUlohou("privacy-retention", privacyRetention)

export const config = {
  name: "privacy-retention",
  // 03:30 — v noci, mimo ranní e-maily a souhrny.
  schedule: "30 3 * * *",
}
