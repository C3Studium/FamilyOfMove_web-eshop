import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { z } from "@medusajs/framework/zod"

import { PRODUCT_REVIEW_MODULE } from "../modules/product-review"
import { sendCustomerEmail } from "./customer-email"
import { customerLocaleOf } from "./customer-locale"
import { notifyMerchant } from "./notify"

/**
 * Recenze podle nařízení o digitálních službách (právní brief G1/G3, 29. 11. 2026).
 * Obchod, který zveřejňuje recenze zákazníků, má povinnosti hostingové služby:
 *
 * - **G1 — nahlášení** (čl. 16): u každé recenze „Nahlásit recenzi" → důvod
 *   a e-mail. Uloží se jako položka zvonku (tabulka notifikací), majitelce
 *   přijde e-mail, nahlašujícímu potvrzení přijetí.
 * - **G3 — odůvodnění** (čl. 17): když majitelka recenzi nepovolí, skryje nebo
 *   archivuje, autor dostane e-mail s důvodem a možností se ozvat.
 */

export { REVIEW_HIDE_REASONS } from "./review-hide-reasons"

const HIDDEN_STATUSES = new Set(["zamítnuto", "archivováno"])

/** Pošle autorům odůvodnění. Chyba u jedné recenze nezastaví ostatní ani změnu stavu. */
export const notifyReviewAuthors = async (
  container: MedusaContainer,
  ids: string[],
  status: string,
  reason: string | null | undefined,
  previous: Map<string, string>
): Promise<number> => {
  const text = (reason ?? "").trim()
  if (!HIDDEN_STATUSES.has(status) || !text) return 0
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const reviews = container.resolve(PRODUCT_REVIEW_MODULE) as any
  const customers = container.resolve(Modules.CUSTOMER)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  let sent = 0
  for (const id of ids) {
    try {
      const review = await reviews.retrieveReview(id)
      if (!review?.customer_id) continue
      const customer = await customers.retrieveCustomer(review.customer_id)
      if (!customer?.email) continue
      const { data: products } = await query.graph({ entity: "product", fields: ["title"], filters: { id: review.product_id } })
      const wasPublic = previous.get(id) === "schváleno"
      await sendCustomerEmail(container, {
        template: "review-hidden",
        to: customer.email,
        key: `review-hidden:${id}:${status}:${Date.now()}`,
        locale: customerLocaleOf(customer) ?? "cs",
        data: {
          customerName: customer.first_name || review.first_name || "",
          productTitle: (products[0] as any)?.title ?? null,
          reviewTitle: review.title ?? null,
          action: wasPublic ? "hidden" : "rejected",
          reason: text,
        },
      })
      sent++
    } catch (error) {
      logger.warn(`[recenze] odůvodnění k recenzi ${id} se nepodařilo poslat: ${String(error)}`)
    }
  }
  return sent
}

/* ── G1: nahlášení recenze ── */

export const ReviewReportSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
  email: z.string().trim().email().max(320),
  website: z.string().max(400).optional(),
})

const WINDOW_MS = 60 * 60 * 1000
const hits = new Map<string, number[]>()
export const withinReportLimit = (key: string, now = Date.now()) => {
  const recent = (hits.get(key) ?? []).filter((stamp) => now - stamp < WINDOW_MS)
  if (recent.length >= 5) return false
  recent.push(now)
  hits.set(key, recent)
  return true
}

export const handleReviewReport = async (
  container: MedusaContainer,
  reviewId: string,
  input: z.infer<typeof ReviewReportSchema>
): Promise<boolean> => {
  const reviews = container.resolve(PRODUCT_REVIEW_MODULE) as any
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const review = await reviews.retrieveReview(reviewId).catch(() => null)
  if (!review || review.status !== "schváleno") return false
  const { data: products } = await query.graph({ entity: "product", fields: ["title", "handle"], filters: { id: review.product_id } })
  const product = products[0] as any
  const stamp = Date.now()
  await notifyMerchant(container, {
    key: `mn:review-report:${reviewId}:${stamp}`,
    title: `Nahlášená recenze — ${product?.title ?? "výrobek"}`,
    description: [
      `Recenze: „${review.title ?? ""}" (${review.rating}/5) od ${review.first_name} ${review.last_name}`.trim(),
      `Text recenze: ${String(review.content ?? "").slice(0, 600)}`,
      `Důvod nahlášení: ${input.reason}`,
      `Nahlásil(a): ${input.email} — odpovězte na tento e-mail, jak jste rozhodla. Recenzi skryjete v Přehled › Recenze.`,
    ].join("\n"),
    audience: "owner",
    urgent: true,
    replyTo: input.email,
  })
  await sendCustomerEmail(container, {
    template: "contact-received",
    to: input.email,
    key: `review-report-received:${reviewId}:${stamp}`,
    locale: "cs",
    data: {
      customerName: "",
      message: `Nahlášení recenze u výrobku ${product?.title ?? ""}\nDůvod: ${input.reason}`,
    },
  })
  return true
}
