/**
 * Tvary dat, která e-mailům skládá backend (5. 12. 2026).
 *
 * Šablony se vykreslují ve storefrontu, data jim ale pořád připravuje
 * backend (Medusa, později Rust) a posílá je v `data` požadavku
 * `POST /api/internal/email/send`. Tady jsou jen TYPY — kopie z backendu,
 * podle kterých šablony čtou. Logika, která data skládá, zůstává v backendu:
 *
 * - `LegalFactKey` — `backend/src/lib/legal-facts.ts`
 * - `EmailLineItem` — `backend/src/lib/email-items.ts`
 * - `OrderLegalDocument`, `OrderLegalEmailData` — `backend/src/lib/legal/order-legal.ts`
 * - `CommissionPaymentsText` — `backend/src/lib/commission-breakdown.ts`
 * - `MerchantOrderSummary` — `backend/src/lib/merchant-order-summary.ts`
 *
 * Změna tvaru v backendu = změna tady (TypeScript ji jinak nepozná, data
 * přicházejí jako JSON).
 */
import type { LegalSlug, SellerFacts } from "./legal"

/** Klíče právních údajů — stejné pořadí jako `LEGAL_FACT_KEYS` v backendu. */
export const LEGAL_FACT_KEYS = [
  "seller.name",
  "seller.address",
  "seller.ico",
  "seller.register",
  "seller.email",
  "seller.phone",
  "seller.web",
  "seller.webUrl",
  "bank.account",
  "vat.status",
  "mto.deposit",
  "course.cancellation",
  "voucher.validity",
  "voucher.remainder",
  "privacy.newsletterTool",
  "privacy.hosting",
  "privacy.analyticsTransfer",
  "withdrawal.returnCostEstimate",
  "course.minAge",
  "course.pickupDeadline",
  "course.organizerCancellation",
  "course.payment",
  "course.children",
  "course.products",
  "course.photos",
  "delivery.dispatchTime",
] as const

export type LegalFactKey = (typeof LEGAL_FACT_KEYS)[number]

export type EmailLineItem = {
  title: string
  /** Provedení (varianta) u výrobku, termín u kurzu. */
  subtitle?: string | null
  quantity?: number | null
  /** Už naformátovaná částka („1 200 Kč"); prázdná se nevypíše. */
  amount?: string | null
  thumbnail?: string | null
  /** Balné, doběrečné — drobný řádek bez fotky a bez pořadového čísla. */
  service?: boolean
}

/** Příloha e-mailu jako odkaz na hostovaný soubor (Resend si ho stáhne sám). */
export type EmailAttachmentRef = { filename: string; url: string }

export type CommissionConfirmationRef = EmailAttachmentRef & { attached: boolean }

export type OrderLegalDocument = {
  slug: LegalSlug
  title: string
  version: string
  /** „15. 10. 2026". */
  version_label: string
  /** Stránka dokumentu na webu (u OP stránka té konkrétní verze). */
  page_url: string
  /** PDF té verze, nebo `null` (nevygenerované, pracovní znění). */
  pdf_url: string | null
  pdf_draft: boolean
  in_manifest: boolean
  /** Přiloženo k e-mailu? */
  attached: boolean
}

export type OrderLegalEmailData = {
  seller: SellerFacts
  terms: OrderLegalDocument | null
  withdrawal: OrderLegalDocument | null
  terms_url: string
  withdrawal_url: string
  complaints_url: string
  privacy_url: string
  /** Názvy položek vyrobených na zakázku — u nich odstoupení neplatí (§ 1837 písm. d). */
  made_to_order_items: string[]
  all_made_to_order: boolean
  commission_confirmation?: CommissionConfirmationRef | null
  commission_confirmations?: CommissionConfirmationRef[]
}

/** Naformátovaný rozpis plateb zakázky (prázdné položky → null). */
export type CommissionPaymentsText = {
  deposit: string | null
  depositInvoiceNumber: string | null
  balance: string | null
  surcharge: string | null
  totalPaid: string
}

export type MerchantOrderSummary = {
  number: string
  created: string
  customer: string
  contact: string
  shipping_method: string
  shipping_price: string
  shipping_address: string
  billing_address: string | null
  payment: string
  items: Array<{ label: string; total: string }>
  subtotal: string
  packaging: string | null
  service: string | null
  discount: string | null
  shipping: string
  total: string
  /** Poznámka zákazníka z kroku „Poznámka" v pokladně. */
  customer_note: string | null
  admin_url: string | null
}
