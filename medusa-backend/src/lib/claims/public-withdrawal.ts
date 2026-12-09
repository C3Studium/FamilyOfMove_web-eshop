import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { z } from "@medusajs/framework/zod"

import { sendCustomerEmail } from "../customer-email"
import { notifyMerchant } from "../notify"
import { CLAIM_CHANNEL_ONLINE } from "./constants"
import { attachParcelTracking, CLAIM_ORDER_FIELDS, listOrderClaims } from "./context"
import { checkClaimRules, createClaim, type ClaimIntakeInput } from "./intake"

/**
 * Veřejný formulář odstoupení od smlouvy (§ 1830a OZ — od 1. 1. 2027;
 * právní brief D1/D3, 29. 11. 2026). Pro zákazníka, který nemá účet ani odkaz
 * z e-mailu: jméno, číslo objednávky a e-mail — přesně ty tři údaje, které zákon
 * chce umožnit vyplnit.
 *
 * ## Každé oznámení se přijme a potvrdí (vývojář, 29. 11.)
 *
 * Odstoupení je účinné odesláním. Kdyby se oznámení s překlepem v e-mailu
 * zahodilo (jako to dělá záložní `POST /store/return-requests`), zákazník by
 * odstoupil a obchod by o tom nevěděl. Proto:
 *
 * - **Sedí číslo i e-mail a pravidla to dovolí** → založí se odstoupení stejně
 *   jako z účtu (`createClaim`): protokol, potvrzení `refund-request` s obsahem
 *   a datem a časem, zvonek a e-mail majitelce.
 * - **Cokoli jiného** (číslo neexistuje, e-mail nesedí, lhůta, zakázka…) →
 *   potvrzení přijetí `withdrawal-received` na zadaný e-mail (obsah + datum
 *   a čas) a e-mail majitelce k ruční kontrole i s důvodem.
 *
 * Odpověď prohlížeči je pokaždé stejná — chybová hláška nesmí prozradit, jestli
 * číslo a e-mail k sobě patří. Potvrzení jde jen na zadaný e-mail a opakuje jen
 * to, co do něj zákazník sám napsal.
 */

export const PublicWithdrawalSchema = z.object({
  name: z.string().trim().min(1).max(200),
  order_number: z.string().trim().min(1).max(40),
  email: z.string().trim().email().max(320),
  /** Nepovinné — např. od kterých výrobků odstupuje. Důvod zákon nechce. */
  note: z.string().trim().max(2000).optional(),
  /** Past na roboty — vyplněné = tichý úspěch bez ničeho. */
  website: z.string().max(400).optional(),
})
export type PublicWithdrawalInput = z.infer<typeof PublicWithdrawalSchema>

/** „#1234", „1234", „objednávka č. 1234" → 1234. */
export const orderNumberFrom = (raw: string): number | null => {
  const digits = /(\d{1,9})/.exec(String(raw ?? ""))?.[1]
  const value = digits ? Number(digits) : NaN
  return Number.isInteger(value) && value > 0 ? value : null
}

const sameEmail = (a: unknown, b: unknown) =>
  String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase()

export type PublicWithdrawalOutcome = { mode: "claim" } | { mode: "manual"; reason: string }

export const publicWithdrawalOutcome = ({
  order,
  email,
  verdict,
}: {
  order: { email?: string | null } | null
  email: string
  verdict: { ok: true } | { ok: false; message: string } | null
}): PublicWithdrawalOutcome => {
  if (!order) return { mode: "manual", reason: "Objednávka s tímto číslem neexistuje." }
  if (!sameEmail(order.email, email)) return { mode: "manual", reason: "E-mail neodpovídá e-mailu u objednávky." }
  if (verdict && verdict.ok === false) return { mode: "manual", reason: verdict.message }
  return { mode: "claim" }
}

/* ── Proti zneužití (posílá e-mail na zadanou adresu) ── */

const WINDOW_MS = 60 * 60 * 1000
const PER_EMAIL = 3
const PER_IP = 10
const hits = new Map<string, number[]>()

const allowed = (key: string, limit: number, now: number) => {
  const recent = (hits.get(key) ?? []).filter((stamp) => now - stamp < WINDOW_MS)
  if (recent.length >= limit) {
    hits.set(key, recent)
    return false
  }
  recent.push(now)
  hits.set(key, recent)
  return true
}

export const withinWithdrawalLimit = (email: string, ip: string | null, now = Date.now()) =>
  allowed(`e:${email.toLowerCase()}`, PER_EMAIL, now) && (!ip || allowed(`i:${ip}`, PER_IP, now))

const pragueDateTime = (date: Date) =>
  new Intl.DateTimeFormat("cs-CZ", {
    timeZone: "Europe/Prague",
    day: "numeric",
    month: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
    .format(date)
    .replace(/\s(\d{1,2}:\d{2})$/, " v $1")
    .replace(/ /g, " ")

/** Zpracuje jedno oznámení. Nikdy nevyhodí kvůli objednávce — jen kvůli nedostupné službě. */
export const handlePublicWithdrawal = async (
  container: MedusaContainer,
  input: PublicWithdrawalInput
): Promise<{ submittedAt: Date; submittedText: string; mode: PublicWithdrawalOutcome["mode"] }> => {
  const now = new Date()
  const submittedText = pragueDateTime(now)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const displayId = orderNumberFrom(input.order_number)

  let order: any = null
  if (displayId) {
    const { data } = await query.graph({ entity: "order", fields: CLAIM_ORDER_FIELDS, filters: { display_id: displayId } })
    order = data[0] ?? null
  }

  let existing: any[] = []
  let verdict: { ok: true } | { ok: false; message: string } | null = null
  const claimInput: ClaimIntakeInput = {
    kind: "odstoupeni",
    reason: input.note ?? "",
    customer_name: input.name,
    requested_resolution: null,
    items: null,
    photos: null,
  }
  if (order && sameEmail(order.email, input.email)) {
    await attachParcelTracking(container, order)
    existing = await listOrderClaims(container, order.id)
    const rules = checkClaimRules(order, existing, claimInput, now)
    verdict = "message" in rules ? { ok: false, message: rules.message } : { ok: true }
  }
  const outcome = publicWithdrawalOutcome({ order, email: input.email, verdict })

  if (outcome.mode === "claim") {
    await createClaim(container, { order, input: claimInput, existingRequests: existing, channel: CLAIM_CHANNEL_ONLINE })
    return { submittedAt: now, submittedText, mode: "claim" }
  }

  const stamp = now.getTime()
  await sendCustomerEmail(container, {
    template: "withdrawal-received",
    to: input.email,
    key: `withdrawal-received:${input.email.toLowerCase()}:${stamp}`,
    locale: "cs",
    data: {
      customerName: input.name,
      orderNumber: input.order_number,
      email: input.email,
      note: input.note ?? null,
      submittedAt: submittedText,
    },
  })
  await notifyMerchant(container, {
    key: `mn:withdrawal-manual:${stamp}`,
    title: `Odstoupení od smlouvy k ruční kontrole (objednávka ${input.order_number})`,
    description: [
      `Odesláno ${submittedText} z veřejného formuláře na webu. Zákazník dostal potvrzení přijetí.`,
      `Proč ručně: ${outcome.reason}`,
      `Jméno: ${input.name} · číslo objednávky: ${input.order_number} · e-mail: ${input.email}`,
      input.note ? `Poznámka: ${input.note}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
    audience: "owner",
    urgent: true,
    replyTo: input.email,
  })
  return { submittedAt: now, submittedText, mode: "manual" }
}
