import { 
  AbstractNotificationProviderService, 
  MedusaError
} from "@medusajs/framework/utils"
import { 
  ProviderSendNotificationDTO, 
  ProviderSendNotificationResultsDTO,
  Logger
} from "@medusajs/framework/types";
import { 
  CreateEmailOptions, 
  Resend
} from "resend";
import { vykresliEmail } from "./neorezavat"
import { hlavickyNeorezavat, neorezavatHtml, novyToken } from "./neorezavat"
import { orderPlacedEmail } from "./emails/order-placed";
import { userInvitedEmail } from "./emails/user-invited"
import { passwordResetEmail } from "./emails/password-reset";
import { emailVerificationEmail } from "./emails/email-verification";
import { variantRestockEmail } from "./emails/restock";
import { abandonedCartEmail } from "./emails/abandoned-cart";
import { merchantNotificationEmail } from "./emails/merchant-notification";
import { merchantDailySummaryEmail } from "./emails/merchant-daily-summary";
import { merchantWeeklySummaryEmail } from "./emails/merchant-weekly-summary";
import { PaymentReceivedEmail } from "./emails/payment-received";
import { PaymentFailedEmail } from "./emails/payment-failed";
import { PaymentPendingEmail } from "./emails/payment-pending";
import { PaymentRefundedEmail } from "./emails/payment-refunded";
import { OrderShipmentEmail } from "./emails/order-shipment";
import { OrderCancelledEmail } from "./emails/order-cancelled";
import { PRIVATE_TTL, privateStorageFromEnv, resolvePrivateUrls } from "../../lib/private-files";
import { OrderProcessingEmail } from "./emails/order-processing";
import { OrderPreparingEmail } from "./emails/order-preparing";
import { OrderReadyEmail } from "./emails/order-ready";
import { OrderEditedEmail } from "./emails/order-edited";
import { CommissionCompletedEmail } from "./emails/commission-completed";
import { CommissionConfirmedEmail } from "./emails/commission-confirmed";
import { ProductionStartedEmail } from "./emails/production-started";
import { CommissionCancelledEmail } from "./emails/commission-cancelled";
import { OrderRefundedEmail } from "./emails/order-refunded";
import { OrderReviewEmail } from "./emails/order-review";
import { OrderReadyPickupEmail } from "./emails/order-ready-pickup";
import { OrderDeliveredEmail } from "./emails/order-delivered";
import { OrderDelayedEmail } from "./emails/order-delayed";
import { WelcomeEmail } from "./emails/welcome";
import { AccountDeletedEmail } from "./emails/account-deleted";
import { ReturnApprovedEmail } from "./emails/return-approved";
import { NewsletterSignupEmail } from "./emails/newsletter-signup";
import { NewsletterUnsubscribeEmail } from "./emails/newsletter-unsubscribe";
import { NewsletterWelcomeEmail } from "./emails/newsletter-welcome";
import { PromotionalEmail } from "./emails/promotional";
import { bundlePublishedEmail } from "./emails/bundle-published";
import { RefundRequestEmail } from "./emails/refund-request";
import { ReturnRejectedEmail } from "./emails/return-rejected";
import { ReturnReceivedEmail } from "./emails/return-received";
import { ReturnResolvedEmail } from "./emails/return-resolved";
import { PriceDropEmail } from "./emails/price-drop";
import { InvoiceIssuedEmail } from "./emails/invoice-issued";
import { ContractResentEmail } from "./emails/contract-resent";
import { SurchargeNoticeEmail } from "./emails/surcharge-notice";
import { SurchargeConfirmedEmail } from "./emails/surcharge-confirmed";
import { CommissionMessageEmail } from "./emails/commission-message";
import { CourseReservationConfirmedEmail } from "./emails/course-reservation-confirmed";
import { CourseTermCancelledEmail } from "./emails/course-term-cancelled";
import { CoursePaymentExpiredEmail } from "./emails/course-payment-expired";
import { CourseReminderEmail } from "./emails/course-reminder";
import { CourseWaitlistSpotEmail } from "./emails/course-waitlist-spot";
import { CourseReservationCancelledEmail } from "./emails/course-reservation-cancelled";
import { CourseRequestEmail } from "./emails/course-request";
import { CourseMessageEmail } from "./emails/course-message";
import { CommissionInquiryReceivedEmail } from "./emails/commission-inquiry-received";
import { ContactReceivedEmail } from "./emails/contact-received";
import { WithdrawalReceivedEmail } from "./emails/withdrawal-received";
import { AccountInactiveEmail } from "./emails/account-inactive";
import { ReviewHiddenEmail } from "./emails/review-hidden";
import { ParcelRegisteredEmail } from "./emails/parcel-registered";
import { GiftVoucherEmail } from "./emails/gift-voucher";
import { GiftVoucherPaymentEmail } from "./emails/gift-voucher-payment";
import { CommissionPriceAgreedEmail } from "./emails/commission-price-agreed";
import { LoyaltyCodeEmail } from "./emails/loyalty-code";
import { CONTACT_EMAIL, withEmailLegalFacts } from "./components/email-ui";
import { loadEmailLegalFacts, loadEmailTexts } from "./live-legal-facts";
import { EMAIL_COPY } from "./email-copy";
import { withEmailTextOverrides, withEmailLocale } from "./components/email-i18n";
import { localizedSubject } from "./subjects";
import { parseEmailLocale, type EmailLocale } from "../../lib/email-locale";
import { localizeStorefrontLinks, storefrontCountryOf, withStorefrontCountry } from "../../lib/storefront-url";
import type { LiveLegalFacts } from "../../lib/legal";
import {

  novyStav,
  proDen,
  rozhodniOKvote,
  textVarovani,
  type StavKvoty,
} from "../../lib/email-quota";

enum Templates {
  ORDER_PLACED = "order-placed",
  USER_INVITED = "user-invited",
  PASSWORD_RESET = "password-reset",
  EMAIL_VERIFICATION = "email-verification",
  VARIANT_RESTOCK = "variant-restock",
  ABANDONED_CART = "abandoned-cart",
  // The merchant's own notifications (WorkflowPlan.md §15) — one template for
  // every bell item that also goes to an inbox; the subject travels in
  // `data.subject` so each e-mail is distinguishable.
  MERCHANT_NOTIFICATION = "merchant-notification",
  MERCHANT_DAILY_SUMMARY = "merchant-daily-summary",
  MERCHANT_WEEKLY_SUMMARY = "merchant-weekly-summary",
  // The lifecycle templates (§16). All 12 existed as files and none were ever
  // sent, because the provider only maps what it lists here.
  PAYMENT_RECEIVED = "payment-received",
  PAYMENT_FAILED = "payment-failed",
  PAYMENT_PENDING = "payment-pending",
  PAYMENT_REFUNDED = "payment-refunded",
  ORDER_SHIPMENT = "order-shipment",
  ORDER_CANCELLED = "order-cancelled",
  ORDER_PROCESSING = "order-processing",
  // „Připravujeme k odeslání" — běžná skladová objednávka se balí (fáze „working").
  ORDER_PREPARING = "order-preparing",
  // „Objednávka je připravená k odeslání" — mezikrok u běžného zboží.
  ORDER_READY = "order-ready",
  ORDER_EDITED = "order-edited",
  // „Vaše zakázka je hotová" — dokončení výroby na zakázku.
  COMMISSION_COMPLETED = "commission-completed",
  // „Zadání je potvrzené" — potvrzení zadání zakázky (před začátkem výroby).
  COMMISSION_CONFIRMED = "commission-confirmed",
  // „Zakázka je ve výrobě" (Z3) — synchronně při „Začít výrobu"; od něj platí
  // nevratnost zálohy. „Zakázka zrušena" (Z4–Z7) — jediný e-mail za zrušení.
  PRODUCTION_STARTED = "production-started",
  COMMISSION_CANCELLED = "commission-cancelled",
  ORDER_REFUNDED = "order-refunded",
  ORDER_REVIEW = "order-review",
  ORDER_READY_PICKUP = "order-ready-pickup",
  ORDER_DELIVERED = "order-delivered",
  ORDER_DELAYED = "order-delayed",
  WELCOME = "welcome",
  ACCOUNT_DELETED = "account-deleted",
  RETURN_APPROVED = "return-approved",
  NEWSLETTER_SIGNUP = "newsletter-signup",
  NEWSLETTER_UNSUBSCRIBE = "newsletter-unsubscribe",
  NEWSLETTER_WELCOME = "newsletter-welcome",
  PROMOTIONAL = "promotional",
  BUNDLE_PUBLISHED = "bundle-published",
  REFUND_REQUEST = "refund-request",
  RETURN_REJECTED = "return-rejected",
  // Modul „Reklamace a zrušení": zboží dorazilo zpět / potvrzení o vyřízení.
  RETURN_RECEIVED = "return-received",
  RETURN_RESOLVED = "return-resolved",
  PRICE_DROP = "price-drop",
  // iDoklad (FINISHINGTODOLIST §1): sent with a link to our own copy of the
  // invoice PDF once the invoice is issued.
  INVOICE_ISSUED = "invoice-issued",
  CONTRACT_RESENT = "contract-resent",
  // Zakázka: „k zakázce přibyl příplatek" — ruční informování zákazníka.
  SURCHARGE_NOTICE = "surcharge-notice",
  // Zakázka: písemné potvrzení příplatku dohodnutého jinou cestou (telefon/e-mail).
  SURCHARGE_CONFIRMED = "surcharge-confirmed",
  // Zakázka: nová zpráva od provozovny v deníku (chat) — viditelný zápis.
  COMMISSION_MESSAGE = "commission-message",
  // Kurzy (docs/kurzy-system.md): the reservation confirmation (paid online /
  // pay on site variants) and the term-cancelled notice.
  COURSE_RESERVATION_CONFIRMED = "course-reservation-confirmed",
  COURSE_TERM_CANCELLED = "course-term-cancelled",
  // Kurzy completion features: the 24h unpaid-expiry notice, the 3-days-out
  // reminder and the waitlist „uvolnilo se místo" notification.
  COURSE_PAYMENT_EXPIRED = "course-payment-expired",
  COURSE_REMINDER = "course-reminder",
  COURSE_WAITLIST_SPOT = "course-waitlist-spot",
  // …and the single-reservation cancellation notice (refund story included).
  COURSE_RESERVATION_CANCELLED = "course-reservation-cancelled",
  // Žádost o místo na plném termínu: přijata / schválena / zamítnuta (data.variant).
  COURSE_REQUEST = "course-request",
  // Zpráva majitelky všem účastníkům termínu (api/admin/courses/terms/[id]/message).
  COURSE_MESSAGE = "course-message",
  // Poptávka zakázky ze stránky Výroba — potvrzení zákazníkovi
  // (api/store/commission-inquiries).
  COMMISSION_INQUIRY_RECEIVED = "commission-inquiry-received",
  // Potvrzení kontaktního formuláře zákazníkovi (15. 11. 2026).
  CONTACT_RECEIVED = "contact-received",
  // Veřejný formulář odstoupení od smlouvy (§ 1830a, právní brief D1, 29. 11. 2026).
  WITHDRAWAL_RECEIVED = "withdrawal-received",
  // Upozornění před zrušením nepoužívaného účtu (právní brief F2).
  ACCOUNT_INACTIVE = "account-inactive",
  // Odůvodnění skryté recenze (DSA čl. 17, právní brief G3).
  REVIEW_HIDDEN = "review-hidden",
  // Zásilka mimo obchod zapsaná u České pošty (stránka Štítky, lib/shipping-label/notice).
  PARCEL_REGISTERED = "parcel-registered",
  // Dárkové poukazy (stránka Poukazy, lib/gift-voucher-emails.ts).
  GIFT_VOUCHER = "gift-voucher",
  GIFT_VOUCHER_PAYMENT = "gift-voucher-payment",
  // Cena po domluvě — domluvená cena + zaplatit zálohu / celé.
  COMMISSION_PRICE_AGREED = "commission-price-agreed",
  // Jednorázový slevový kód pro stálého zákazníka (lib/loyalty-code.ts).
  LOYALTY_CODE = "loyalty-code",
  // TODO(emails): the remaining templates in ./emails/ are designed but have
  // no trigger to hang off yet. Register them here (both enums + the map +
  // a subject) once the underlying feature exists:
  //
  // - delivery-failed — needs carrier tracking-status polling. The Zásilkovna
  //   and Balíkovna fulfillment providers create shipments but expose no
  //   status lookup; each carrier's tracking API would be its own client.
  // - password-changed / email-change / sign-in-notification — Medusa's auth
  //   module emits no events for these moments; wiring them would mean
  //   intercepting core auth routes.
  // - account-change — customer.updated exists but fires on every edit with
  //   only an id, so it cannot tell a meaningful change from noise.
  // - address-added — deliberately NOT wired: checkout creates addresses, so
  //   every first purchase would trigger a confusing "address added" mail.
  // - payment-cancelled — deliberately NOT wired: a cancelled checkout
  //   payment never completes the cart (no order exists; abandoned-cart
  //   covers it) and failed balance payments already send payment-failed.
  // - order-refunded — wired since 2026-08-18: the „Vrátit rozdíl" action
  //   (/admin/merchant-orders/:id/refund-difference) sends it after settling
  //   a customer-edit or cancelled-commission refund.
}

// WIP: Create a type for the templates - for all needed emails that will be send to customers
// workflow has to be defined and the email templates have to be created, and subscribers have to be created for the emails, so that they can be used in the service
// and added to the templates object below

const templates: {[key in Templates]?: (props: unknown) => React.ReactNode} = {
  [Templates.ORDER_PLACED]: orderPlacedEmail,
  [Templates.USER_INVITED]: userInvitedEmail,
  [Templates.PASSWORD_RESET]: passwordResetEmail,
  [Templates.EMAIL_VERIFICATION]: emailVerificationEmail,
  [Templates.VARIANT_RESTOCK]: variantRestockEmail,
  [Templates.ABANDONED_CART]: abandonedCartEmail,
  [Templates.MERCHANT_NOTIFICATION]: merchantNotificationEmail,
  [Templates.MERCHANT_DAILY_SUMMARY]: merchantDailySummaryEmail,
  [Templates.MERCHANT_WEEKLY_SUMMARY]: merchantWeeklySummaryEmail,
  [Templates.PAYMENT_RECEIVED]: PaymentReceivedEmail,
  [Templates.PAYMENT_FAILED]: PaymentFailedEmail,
  [Templates.PAYMENT_PENDING]: PaymentPendingEmail,
  [Templates.PAYMENT_REFUNDED]: PaymentRefundedEmail,
  [Templates.ORDER_SHIPMENT]: OrderShipmentEmail,
  [Templates.ORDER_CANCELLED]: OrderCancelledEmail,
  [Templates.ORDER_PROCESSING]: OrderProcessingEmail,
  [Templates.ORDER_PREPARING]: OrderPreparingEmail,
  [Templates.ORDER_READY]: OrderReadyEmail,
  [Templates.ORDER_EDITED]: OrderEditedEmail,
  [Templates.COMMISSION_COMPLETED]: CommissionCompletedEmail,
  [Templates.COMMISSION_CONFIRMED]: CommissionConfirmedEmail,
  [Templates.PRODUCTION_STARTED]: ProductionStartedEmail,
  [Templates.COMMISSION_CANCELLED]: CommissionCancelledEmail,
  [Templates.ORDER_REFUNDED]: OrderRefundedEmail,
  [Templates.ORDER_REVIEW]: OrderReviewEmail,
  [Templates.ORDER_READY_PICKUP]: OrderReadyPickupEmail,
  [Templates.ORDER_DELIVERED]: OrderDeliveredEmail,
  [Templates.ORDER_DELAYED]: OrderDelayedEmail,
  [Templates.WELCOME]: WelcomeEmail,
  [Templates.ACCOUNT_DELETED]: AccountDeletedEmail,
  [Templates.RETURN_APPROVED]: ReturnApprovedEmail,
  [Templates.NEWSLETTER_SIGNUP]: NewsletterSignupEmail,
  [Templates.NEWSLETTER_UNSUBSCRIBE]: NewsletterUnsubscribeEmail,
  [Templates.NEWSLETTER_WELCOME]: NewsletterWelcomeEmail,
  [Templates.PROMOTIONAL]: PromotionalEmail,
  [Templates.BUNDLE_PUBLISHED]: bundlePublishedEmail,
  [Templates.REFUND_REQUEST]: RefundRequestEmail,
  [Templates.RETURN_REJECTED]: ReturnRejectedEmail,
  [Templates.RETURN_RECEIVED]: ReturnReceivedEmail,
  [Templates.RETURN_RESOLVED]: ReturnResolvedEmail,
  [Templates.PRICE_DROP]: PriceDropEmail,
  [Templates.INVOICE_ISSUED]: InvoiceIssuedEmail,
  [Templates.CONTRACT_RESENT]: ContractResentEmail,
  [Templates.SURCHARGE_NOTICE]: SurchargeNoticeEmail,
  [Templates.SURCHARGE_CONFIRMED]: SurchargeConfirmedEmail,
  [Templates.COMMISSION_MESSAGE]: CommissionMessageEmail,
  [Templates.COURSE_RESERVATION_CONFIRMED]: CourseReservationConfirmedEmail,
  [Templates.COURSE_TERM_CANCELLED]: CourseTermCancelledEmail,
  [Templates.COURSE_PAYMENT_EXPIRED]: CoursePaymentExpiredEmail,
  [Templates.COURSE_REMINDER]: CourseReminderEmail,
  [Templates.COURSE_WAITLIST_SPOT]: CourseWaitlistSpotEmail,
  [Templates.COURSE_RESERVATION_CANCELLED]: CourseReservationCancelledEmail,
  [Templates.COURSE_REQUEST]: CourseRequestEmail,
  [Templates.COURSE_MESSAGE]: CourseMessageEmail,
  [Templates.COMMISSION_INQUIRY_RECEIVED]: CommissionInquiryReceivedEmail,
  [Templates.CONTACT_RECEIVED]: ContactReceivedEmail,
  [Templates.WITHDRAWAL_RECEIVED]: WithdrawalReceivedEmail,
  [Templates.ACCOUNT_INACTIVE]: AccountInactiveEmail,
  [Templates.REVIEW_HIDDEN]: ReviewHiddenEmail,
  [Templates.PARCEL_REGISTERED]: ParcelRegisteredEmail,
  [Templates.GIFT_VOUCHER]: GiftVoucherEmail,
  [Templates.GIFT_VOUCHER_PAYMENT]: GiftVoucherPaymentEmail,
  [Templates.COMMISSION_PRICE_AGREED]: CommissionPriceAgreedEmail,
  [Templates.LOYALTY_CODE]: LoyaltyCodeEmail,
}

export enum EmailTemplates {
  ORDER_PLACED = "order-placed",
  USER_INVITED = "user-invited",
  PASSWORD_RESET = "password-reset",
  EMAIL_VERIFICATION = "email-verification",
  VARIANT_RESTOCK = "variant-restock",
  ABANDONED_CART = "abandoned-cart",
  MERCHANT_NOTIFICATION = "merchant-notification",
  MERCHANT_DAILY_SUMMARY = "merchant-daily-summary",
  MERCHANT_WEEKLY_SUMMARY = "merchant-weekly-summary",
  // The lifecycle templates (§16). All 12 existed as files and none were ever
  // sent, because the provider only maps what it lists here.
  PAYMENT_RECEIVED = "payment-received",
  PAYMENT_FAILED = "payment-failed",
  PAYMENT_PENDING = "payment-pending",
  PAYMENT_REFUNDED = "payment-refunded",
  ORDER_SHIPMENT = "order-shipment",
  ORDER_CANCELLED = "order-cancelled",
  ORDER_PROCESSING = "order-processing",
  // „Připravujeme k odeslání" — běžná skladová objednávka se balí (fáze „working").
  ORDER_PREPARING = "order-preparing",
  // „Objednávka je připravená k odeslání" — mezikrok u běžného zboží.
  ORDER_READY = "order-ready",
  ORDER_EDITED = "order-edited",
  // „Vaše zakázka je hotová" — dokončení výroby na zakázku.
  COMMISSION_COMPLETED = "commission-completed",
  // „Zadání je potvrzené" — potvrzení zadání zakázky (před začátkem výroby).
  COMMISSION_CONFIRMED = "commission-confirmed",
  // „Zakázka je ve výrobě" (Z3) — synchronně při „Začít výrobu"; od něj platí
  // nevratnost zálohy. „Zakázka zrušena" (Z4–Z7) — jediný e-mail za zrušení.
  PRODUCTION_STARTED = "production-started",
  COMMISSION_CANCELLED = "commission-cancelled",
  ORDER_REFUNDED = "order-refunded",
  ORDER_REVIEW = "order-review",
  ORDER_READY_PICKUP = "order-ready-pickup",
  ORDER_DELIVERED = "order-delivered",
  ORDER_DELAYED = "order-delayed",
  WELCOME = "welcome",
  ACCOUNT_DELETED = "account-deleted",
  RETURN_APPROVED = "return-approved",
  NEWSLETTER_SIGNUP = "newsletter-signup",
  NEWSLETTER_UNSUBSCRIBE = "newsletter-unsubscribe",
  NEWSLETTER_WELCOME = "newsletter-welcome",
  PROMOTIONAL = "promotional",
  BUNDLE_PUBLISHED = "bundle-published",
  REFUND_REQUEST = "refund-request",
  RETURN_REJECTED = "return-rejected",
  RETURN_RECEIVED = "return-received",
  RETURN_RESOLVED = "return-resolved",
  PRICE_DROP = "price-drop",
  INVOICE_ISSUED = "invoice-issued",
  CONTRACT_RESENT = "contract-resent",
  SURCHARGE_NOTICE = "surcharge-notice",
  SURCHARGE_CONFIRMED = "surcharge-confirmed",
  COMMISSION_MESSAGE = "commission-message",
  COURSE_RESERVATION_CONFIRMED = "course-reservation-confirmed",
  COURSE_TERM_CANCELLED = "course-term-cancelled",
  COURSE_PAYMENT_EXPIRED = "course-payment-expired",
  COURSE_REMINDER = "course-reminder",
  COURSE_WAITLIST_SPOT = "course-waitlist-spot",
  COURSE_RESERVATION_CANCELLED = "course-reservation-cancelled",
  // Žádost o místo na plném termínu: přijata / schválena / zamítnuta (data.variant).
  COURSE_REQUEST = "course-request",
  COURSE_MESSAGE = "course-message",
  COMMISSION_INQUIRY_RECEIVED = "commission-inquiry-received",
  CONTACT_RECEIVED = "contact-received",
  // Veřejný formulář odstoupení od smlouvy (§ 1830a, právní brief D1, 29. 11. 2026).
  WITHDRAWAL_RECEIVED = "withdrawal-received",
  // Upozornění před zrušením nepoužívaného účtu (právní brief F2).
  ACCOUNT_INACTIVE = "account-inactive",
  // Odůvodnění skryté recenze (DSA čl. 17, právní brief G3).
  REVIEW_HIDDEN = "review-hidden",
  // Zásilka mimo obchod zapsaná u České pošty (stránka Štítky, lib/shipping-label/notice).
  PARCEL_REGISTERED = "parcel-registered",
  // Dárkové poukazy (stránka Poukazy, lib/gift-voucher-emails.ts).
  GIFT_VOUCHER = "gift-voucher",
  GIFT_VOUCHER_PAYMENT = "gift-voucher-payment",
  // Cena po domluvě — domluvená cena + zaplatit zálohu / celé.
  COMMISSION_PRICE_AGREED = "commission-price-agreed",
  LOYALTY_CODE = "loyalty-code",
}

/**
 * Turns whatever Resend (or the network) handed back into one readable line.
 *
 * The SDK reports failures two different ways — a returned `error` object for
 * API-level rejections and a thrown exception for transport problems — and both
 * used to end up in the log as `[object Object]` or nothing at all. The name is
 * kept because it is the part that says *whose* fault it is:
 * `validation_error` / `missing_api_key` are ours, `rate_limit_exceeded` and
 * `application_error` are Resend's.
 */
export const describeResendError = (error: unknown): string => {
  if (!error) {
    return "Resend nevrátil ID e-mailu ani chybu."
  }
  if (typeof error === "string") {
    return error
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`
  }
  if (typeof error === "object") {
    const candidate = error as { name?: unknown; message?: unknown; statusCode?: unknown }
    const parts = [
      typeof candidate.name === "string" ? candidate.name : null,
      typeof candidate.message === "string" ? candidate.message : null,
      typeof candidate.statusCode === "number" ? `HTTP ${candidate.statusCode}` : null,
    ].filter(Boolean)

    if (parts.length) {
      return parts.join(": ")
    }
  }
  return JSON.stringify(error)
}

/** Příloha e-mailu jako odkaz na hostovaný soubor (Resend si ho stáhne sám). */
export type EmailAttachmentRef = { filename: string; url: string }

/** Strop příloh na jeden e-mail — víc nikdy nepotřebujeme, víc je chyba volajícího. */
export const MAX_EMAIL_ATTACHMENTS = 5

/** Klíče v `data`, které jsou přepravní metadata, ne obsah šablony. */
const TRANSPORT_KEYS = ["__resendTags", "__attachments"] as const

/**
 * Přílohy z `data.__attachments` — pole `{ filename, url }`.
 *
 * Proč v `data`, a ne jako volba volání: notifikační modul ukládá jen `data`
 * a opakované odeslání (`/prehled/emaily`) skládá e-mail znovu z něj. Příloha
 * mimo `data` by se při opakování ztratila. Proto se posílá ODKAZ (Resend
 * `attachments[].path`), ne obsah souboru — řádek notifikace zůstane malý.
 *
 * Přijme jen: https URL, název souboru `.pdf` bez cesty, nejvýš
 * `MAX_EMAIL_ATTACHMENTS`. Cokoli jiného se tiše vynechá (a nikdy neskončí
 * v šabloně).
 */
export const attachmentsFromData = (data: unknown): EmailAttachmentRef[] => {
  const raw =
    data && typeof data === "object"
      ? (data as Record<string, unknown>).__attachments
      : undefined
  if (!Array.isArray(raw)) {
    return []
  }
  const valid: EmailAttachmentRef[] = []
  for (const item of raw) {
    const filename = typeof item?.filename === "string" ? item.filename.trim() : ""
    const url = typeof item?.url === "string" ? item.url.trim() : ""
    if (!/^[^\\/:*?"<>|\u0000-\u001f]{1,120}\.pdf$/i.test(filename)) {
      continue
    }
    let parsed: URL | null = null
    try {
      parsed = new URL(url)
    } catch {
      parsed = null
    }
    if (!parsed || parsed.protocol !== "https:") {
      continue
    }
    valid.push({ filename, url: parsed.toString() })
    if (valid.length >= MAX_EMAIL_ATTACHMENTS) {
      break
    }
  }
  return valid
}

/** `data` pro šablonu — bez přepravních klíčů (`__resendTags`, `__attachments`). */
export const templateDataOf = (data: unknown): unknown => {
  if (
    !data ||
    typeof data !== "object" ||
    !TRANSPORT_KEYS.some((key) => key in (data as Record<string, unknown>))
  ) {
    return data
  }
  const rest = { ...(data as Record<string, unknown>) }
  for (const key of TRANSPORT_KEYS) {
    delete rest[key]
  }
  return rest
}

/**
 * Má smysl zkusit e-mail znovu bez příloh? Jen když Resend e-mail odmítl
 * (vrácená chyba API) — ne u kvóty, rate limitu nebo klíče, kde by druhý
 * pokus dopadl stejně, a ne u chyby sítě, kterou řeší opakování notifikace.
 */
export const shouldRetryWithoutAttachments = (error: unknown): boolean => {
  if (!error || typeof error !== "object" || error instanceof Error) {
    return false
  }
  const name = String((error as { name?: unknown }).name ?? "").toLowerCase()
  return ![
    "rate_limit_exceeded",
    "daily_quota_exceeded",
    "monthly_quota_exceeded",
    "missing_api_key",
    "invalid_api_key",
    "restricted_api_key",
  ].includes(name)
}

type ResendOptions = {
  api_key: string
  from: string
  html_templates?: Record<string, {
    subject?: string
    content: string
  }>
}

type InjectedDependencies = {
  logger: Logger
}

/**
 * Značka v `data`, kterou se varování o vyčerpaném stropu pozná samo —
 * musí projít i ve chvíli, kdy se všechno ostatní už zastavuje.
 */
const ZNACKA_VAROVANI = "__kvota_varovani"

class ResendNotificationProviderService extends AbstractNotificationProviderService {
  static identifier = "notification-resend"
  private resendClient: Resend
  private options: ResendOptions
  private logger: Logger
  /** Denní počítadlo odeslaných zpráv — viz `lib/email-quota.ts`. */
  private kvotaStav: StavKvoty = novyStav(new Date())
  /**
   * Právní údaje pro patičku (identita prodávající, kontakt) z nastavení
   * obchodu — `live-legal-facts.ts`. Nikdy nevyhodí; `null` = patička vezme
   * manifest. Pole, ne import natvrdo, ať ho test může podstrčit.
   */
  protected loadLegalFacts: () => Promise<LiveLegalFacts | null> = loadEmailLegalFacts
  /** Vlastní znění z administrace → Emaily; v testech se dá podvrhnout. */
  protected loadTexts: (template: string) => Promise<Record<string, string> | null> = loadEmailTexts

  constructor(
    { logger }: InjectedDependencies, 
    options: ResendOptions
  ) {
    super()
    this.resendClient = new Resend(options.api_key)
    this.options = options
    this.logger = logger
  }

  static validateOptions(options: Record<any, any>) {
    if (!options.api_key) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Option `api_key` is required in the provider's options."
      )
    }
    if (!options.from) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Option `from` is required in the provider's options."
      )
    }
  }

  getTemplate(template: Templates) {
    if (this.options.html_templates?.[template]) {
      return this.options.html_templates[template].content
    }
    const allowedTemplates = Object.keys(templates)

    if (!allowedTemplates.includes(template)) {
      return null
    }

    return templates[template]
  }

  getTemplateSubject(template: Templates, locale?: EmailLocale | null) {
    if (this.options.html_templates?.[template]?.subject) {
      return this.options.html_templates[template].subject
    }
    // Jazyk zákazníka (`data.locale`, lib/email-locale) — překlady v
    // ./subjects; co tam není (majitelka, kurzy), zůstává česky níž.
    const translated = localizedSubject(template, locale)
    if (translated) {
      return translated
    }
    switch(template) {
      case Templates.ORDER_PLACED:
        return "Objednávku mám, děkuji"
      case Templates.USER_INVITED:
        return "Pozvánka do administrace Demo Shop"
      case Templates.PASSWORD_RESET:
        return "Nové heslo — odkaz platí 15 minut"
      case Templates.EMAIL_VERIFICATION:
        return "Potvrďte svou e-mailovou adresu"
      case Templates.VARIANT_RESTOCK:
        return "Váš oblíbený kousek je zpátky skladem"
      case Templates.ABANDONED_CART:
        return "Zapomněli jste na něco?"
      case Templates.MERCHANT_NOTIFICATION:
        return "Upozornění z e-shopu"
      case Templates.MERCHANT_DAILY_SUMMARY:
        return "Denní souhrn"
      case Templates.MERCHANT_WEEKLY_SUMMARY:
        return "Týdenní souhrn"
      // §16 subjects, verbatim.
      case Templates.PAYMENT_RECEIVED:
        return "Platba dorazila, děkuji"
      case Templates.PAYMENT_FAILED:
        return "Platba neprošla — zkuste to prosím znovu"
      case Templates.PAYMENT_PENDING:
        // The one send site is the made-to-order balance request — the subject
        // says what is wanted, not a vague „odkaz k platbě".
        return "Prosím o doplatek za vaši zakázku"
      case Templates.PAYMENT_REFUNDED:
        return "Vracím vám peníze"
      case Templates.ORDER_SHIPMENT:
        return "Objednávka je na cestě k vám"
      case Templates.ORDER_CANCELLED:
        return "Vaše objednávka je zrušená"
      case Templates.ORDER_PROCESSING:
        // OP čl. IX a FAQ jmenují tento e-mail „Zakázka je ve výrobě“ — předmět
        // tak musí začínat, od něj běží lhůta a nevratnost zálohy (Z3).
        return "Zakázka je ve výrobě — pustila jsem se do ní"
      case Templates.PRODUCTION_STARTED:
        // Z3: zahájení výroby platí od tohoto e-mailu — předmět říká přímo, co se stalo.
        return "Zakázka je ve výrobě — pustila jsem se do ní"
      case Templates.COMMISSION_CANCELLED:
        return "Zakázka je zrušená — jak je to s penězi"
      case Templates.COMMISSION_CONFIRMED:
        return "Zadání vaší zakázky je potvrzené"
      case Templates.ORDER_PREPARING:
        return "Vaši objednávku právě balím"
      case Templates.ORDER_EDITED:
        return "Úpravu objednávky mám uloženou"
      case Templates.ORDER_READY:
        return "Zabaleno, čeká jen na dopravce"
      case Templates.COMMISSION_COMPLETED:
        return "Vaše zakázka je hotová"
      case Templates.ORDER_REFUNDED:
        return "Peníze jsou na cestě zpět k vám"
      case Templates.ORDER_REVIEW:
        return "Jak se vám s ním žije?"
      case Templates.ORDER_READY_PICKUP:
        // Personal pickup at the atelier — nothing was posted, so no „zásilka".
        return "Objednávka na vás čeká v dílně"
      case Templates.ORDER_DELIVERED:
        // Sent on the personal-pickup handover (delivery.created) — the
        // customer just carried the objects home themselves.
        return "Kousky jsou u vás — děkuji"
      case Templates.ORDER_DELAYED:
        return "Omlouvám se, objednávka se zdrží"
      case Templates.WELCOME:
        return "Vítejte v Demo Shop"
      case Templates.ACCOUNT_DELETED:
        return "Váš účet jsem smazala"
      case Templates.RETURN_APPROVED:
        return "Vaši žádost jsem schválila"
      case Templates.NEWSLETTER_SIGNUP:
        return "Novinky z dílny — potvrďte prosím odběr"
      case Templates.NEWSLETTER_UNSUBSCRIBE:
        return "Odhlášení z novinek je hotové"
      case Templates.NEWSLETTER_WELCOME:
        return "Odběr novinek je potvrzený — děkuji"
      case Templates.PROMOTIONAL:
        return "Kousky z dílny za nižší cenu"
      case Templates.BUNDLE_PUBLISHED:
        return "Nový balíček z dílny"
      case Templates.REFUND_REQUEST:
        // Výchozí; intake posílá předmět podle druhu v `data.subject`
        // („Reklamaci jsme přijali" / „Odstoupení od smlouvy jsme přijali").
        return "Vaši žádost jsem přijala"
      case Templates.RETURN_REJECTED:
        return "Žádosti bohužel nemohu vyhovět"
      case Templates.RETURN_RECEIVED:
        return "Zboží ke mně dorazilo"
      case Templates.RETURN_RESOLVED:
        return "Potvrzení o vyřízení"
      case Templates.PRICE_DROP:
        return "Oblíbený kousek má nižší cenu"
      case Templates.INVOICE_ISSUED:
        return "Faktura k vaší objednávce"
      case Templates.CONTRACT_RESENT:
        return "Potvrzení smlouvy k vaší objednávce"
      case Templates.COURSE_RESERVATION_CONFIRMED:
        // Výchozí; potvrzení posílá předmět podle stavu v `data.subject` (course-emails.ts).
        return "Rezervace kurzu výrobků"
      case Templates.COURSE_TERM_CANCELLED:
        return "Termín kurzu se ruší — omlouvám se"
      case Templates.COURSE_PAYMENT_EXPIRED:
        return "Rezervace kurzu vypršela — platba nedorazila"
      case Templates.COURSE_REMINDER:
        return "Připomínka: kurz výrobků už za pár dní"
      case Templates.COURSE_WAITLIST_SPOT:
        return "Na kurzu je volné místo"
      case Templates.COURSE_RESERVATION_CANCELLED:
        return "Rezervace kurzu je zrušená"
      case Templates.COURSE_REQUEST:
        // Výchozí; odesílatel posílá předmět podle stavu v `data.subject`.
        return "Žádost o místo na kurzu"
      case Templates.COURSE_MESSAGE:
        // Výchozí; rozeslání posílá předmět (vlastní nebo s názvem kurzu) v `data.subject`.
        return "Zpráva ke kurzu výrobků"
      case Templates.COMMISSION_INQUIRY_RECEIVED:
        return "Děkuji za poptávku — ozvu se s nabídkou"
      case Templates.CONTACT_RECEIVED:
        return "Vaše zpráva dorazila — ozvu se do dvou pracovních dnů"
      case Templates.WITHDRAWAL_RECEIVED:
        return "Potvrzení přijetí oznámení o odstoupení od smlouvy"
      case Templates.ACCOUNT_INACTIVE:
        return "Váš účet tři roky nikdo nepoužil — zrušíme ho"
      case Templates.REVIEW_HIDDEN:
        return "Vaše recenze v e-shopu není — důvod"
      case Templates.PARCEL_REGISTERED:
        return "Posílám vám balík — číslo zásilky"
      case Templates.GIFT_VOUCHER:
        return "Dárkový poukaz do Demo Shop"
      case Templates.GIFT_VOUCHER_PAYMENT:
        return "Dárkový poukaz — odkaz k zaplacení"
      case Templates.COMMISSION_PRICE_AGREED:
        return "Domluvená cena za vaši zakázku"
      case Templates.LOYALTY_CODE:
        return "Malé poděkování — slevový kód jen pro vás"
      case Templates.SURCHARGE_NOTICE:
        return "K vaší zakázce přibyl příplatek"
      case Templates.SURCHARGE_CONFIRMED:
        return "Příplatek k zakázce — jak jsme se domluvili"
      case Templates.COMMISSION_MESSAGE:
        return "Zpráva z dílny k vaší zakázce"
      // WIP: Add more cases for other templates as needed
      default:
        return "Zpráva z Demo Shop"
    }
    
  }

  /** Denní strop z prostředí. 0 nebo nesmysl = hlídání vypnuté. */
  private denniKvota(): number {
    const hodnota = Number(process.env.RESEND_DAILY_QUOTA ?? 100)
    return Number.isFinite(hodnota) ? hodnota : 0
  }

  /**
   * Poslední zpráva ze stropu: e-mail majitelce, že strop došel.
   *
   * Posílá se PŘÍMO přes Resend, ne přes notifikační modul. Ten je totiž
   * právě uprostřed rozesílání a volal by tenhle provider znovu — a kromě
   * toho by varování skončilo ve frontě za zprávami, které už neprojdou.
   * Cena za to je, že varování není vidět v Přehled → Odeslané e-maily;
   * v Resendu a v logu ano.
   */
  /**
   * Odeslat e-mail tak, aby ho Gmail ani jiný klient neschoval do „•••"
   * (viz ./neorezavat). Šablonu vykreslí sem — uvnitř téhož volání, ve kterém
   * běží `withStorefrontCountry` — a pošle hotové HTML.
   */
  private async posliCele(options: CreateEmailOptions) {
    const token = novyToken()
    const { react, ...zbytek } = options as CreateEmailOptions & { react?: React.ReactElement }
    const html = react
      ? await vykresliEmail(react)
      : typeof (options as { html?: unknown }).html === "string"
        ? ((options as { html: string }).html)
        : null
    const hlavicky = {
      ...(((options as { headers?: Record<string, string> }).headers) ?? {}),
      ...hlavickyNeorezavat(token),
    }
    if (html === null) {
      return this.resendClient.emails.send({ ...options, headers: hlavicky } as CreateEmailOptions)
    }
    return this.resendClient.emails.send({
      ...zbytek,
      html: neorezavatHtml(html, token),
      headers: hlavicky,
    } as CreateEmailOptions)
  }

  private async posliVarovaniOKvote(kvota: number): Promise<boolean> {
    const prijemce = (process.env.OWNER_NOTIFICATION_EMAIL ?? "").trim()
    const text = textVarovani(kvota, this.kvotaStav.den)

    if (!prijemce) {
      this.logger.error(
        "[resend] Denní strop e-mailů je vyčerpaný, ale nemám komu to říct — " +
          "OWNER_NOTIFICATION_EMAIL není nastavená."
      )
      return false
    }

    try {
      const { data, error } = await this.resendClient.emails.send({
        from: this.options.from,
        to: [prijemce],
        subject: text.predmet,
        react: merchantNotificationEmail({
          title: text.nadpis,
          description: text.popis,
          urgent: true,
        }) as React.ReactElement,
      } as CreateEmailOptions)

      if (error || !data) {
        this.logger.error(
          "[resend] Nepodařilo se odeslat varování o vyčerpaném stropu: " +
            describeResendError(error)
        )
        return false
      }

      this.logger.error(
        `[resend] Denní strop ${kvota} e-mailů je vyčerpaný. ` +
          `Poslední kus stropu jsem utratil za varování na ${prijemce}.`
      )
      return true
    } catch (chyba) {
      this.logger.error(
        "[resend] Varování o vyčerpaném stropu se nepodařilo odeslat: " +
          describeResendError(chyba)
      )
      return false
    }
  }

  async send(
    notification: ProviderSendNotificationDTO
  ): Promise<ProviderSendNotificationResultsDTO> {
    const template = this.getTemplate(notification.template as Templates)

    if (!template) {
      // Throw rather than return: a returned result is recorded as a *successful*
      // notification, so an unregistered template used to look delivered while
      // the customer got nothing. Throwing makes the notification module mark the
      // row `status = failure` (notification-module-service.js:95-99), which is
      // what the bell, /prehled/emaily and notification #15 all read.
      const message =
        `Nepodařilo se odeslat e-mail: šablona "${notification.template}" není v Resend providovi zaregistrovaná. ` +
        `Registrované šablony: ${Object.values(Templates).join(", ")}.`
      this.logger.error(
        `[resend] ${message} (příjemce: ${notification.to}, kanál: ${notification.channel})`
      )
      throw new MedusaError(MedusaError.Types.INVALID_DATA, message)
    }

    // Soukromé doklady (faktura, poukaz, pozvánka…) jdou ven jen jako podepsaný
    // odkaz na 7 dní — v příloze i v textu. V řádku notifikace zůstává adresa
    // na backend, ne podepsaný odkaz (lib/private-files.ts).
    notification = {
      ...notification,
      data: await resolvePrivateUrls(notification.data, PRIVATE_TTL.email, privateStorageFromEnv().signer),
    }

    // A per-send subject wins over the template default. Merchant notifications
    // all share one template but must not all share one subject line — an inbox
    // full of identical subjects is unreadable. Templates that do not set it
    // behave exactly as before.
    const providedSubject = (notification.data as Record<string, unknown> | undefined)?.subject

    // Jazyk zákazníka (`data.locale`, zapisuje `sendCustomerEmail` podle
    // objednávky) — předmět i šablona. Bez něj česky, jako dřív; e-maily
    // majitelce ho nenesou nikdy. Uložený v `data`, takže opakované odeslání
    // z /prehled/emaily jde ve stejném jazyce.
    const emailLocale = parseEmailLocale(
      (notification.data as Record<string, unknown> | undefined)?.locale
    )

    // Optional per-send Reply-To: the contact form routes the customer's own
    // address here, so the owner answers the person by hitting „Odpovědět"
    // instead of replying to her own shop.
    const providedReplyTo = (notification.data as Record<string, unknown> | undefined)?.reply_to

    // Optional per-send Resend tags (`data.__resendTags`): the newsletter
    // fan-out stamps each campaign e-mail with its campaign tag so delivery
    // reports can be matched back (`lib/newsletter-events.ts`). The field is
    // transport metadata, not content — it is lifted out here and never
    // reaches the template's props.
    const providedTags = (notification.data as Record<string, unknown> | undefined)?.__resendTags
    const resendTags = Array.isArray(providedTags)
      ? providedTags.filter(
          (tag): tag is { name: string; value: string } =>
            !!tag &&
            typeof (tag as { name?: unknown }).name === "string" &&
            typeof (tag as { value?: unknown }).value === "string"
        )
      : []

    // Optional per-send attachments (`data.__attachments`, hosted URLs) — the
    // order confirmation carries the PDF of the terms it was concluded under
    // (§ 1827 odst. 2 OZ). Transport metadata like the tags: lifted out here,
    // never part of the template's props.
    const attachments = attachmentsFromData(notification.data)
    // Odkazy na storefront do země jazyka e-mailu (`/cz/…` → `/sk/…`).
    // Země odkazů: `data.link_country` (sendCustomerEmail), jinak země
    // objednávky v datech (potvrzení objednávky jde mimo sendCustomerEmail).
    const rawData = (notification.data ?? {}) as Record<string, unknown>
    const linkCountry =
      emailLocale && emailLocale !== "cs"
        ? (typeof rawData.link_country === "string" ? rawData.link_country : null) ??
          storefrontCountryOf(rawData.order)
        : null
    const templateData = localizeStorefrontLinks(templateDataOf(notification.data), emailLocale, linkCountry)

    // Živé právní údaje do patičky — čtou se při každém odeslání (i při
    // opakování z /prehled/emaily), takže e-mail ukáže to, co je teď
    // v administraci. Vykreslení zůstává synchronní: údaje jdou do šablony
    // kontextem (`withEmailLegalFacts`), ne přes `data`.
    const legalFacts =
      typeof template === "string" ? null : await this.loadLegalFacts().catch(() => null)

    // Vlastní znění z administrace → Emaily — jen česky (překlady zůstávají
    // z kódu) a jen u šablon z kódu, ne u HTML šablon z nastavení provideru.
    const ownTexts =
      typeof template === "string" || (emailLocale && emailLocale !== "cs")
        ? null
        : await this.loadTexts(String(notification.template)).catch(() => null)
    const ownCopy = EMAIL_COPY[String(notification.template)]
    const textOverrides = ownTexts && ownCopy ? { copy: ownCopy, values: ownTexts } : null

    /*
     * Jednoklikové odhlášení (RFC 8058) u všeho, co nese odhlašovací odkaz.
     *
     * Odkaz v patičce zná jen člověk, který e-mail otevře. Poštovní klienti
     * (Gmail, Seznam, Outlook) ale umí nabídnout „Odhlásit odběr" přímo
     * v záhlaví zprávy — a berou ho právě z těchhle hlaviček. Bez nich
     * zbývá uživateli tlačítko „spam", což je horší pro něj i pro doručitelnost
     * všech ostatních e-mailů z téhle domény.
     *
     * `List-Unsubscribe-Post` znamená, že se odhlášení provede POSTem na ten
     * odkaz bez dalšího potvrzování; proto má `/newsletter/unsubscribe` vedle
     * GET i POST.
     *
     * Hlavičky se odvozují z dat šablony, ne z jejího jména — kdo přidá
     * odhlašovací odkaz do další šablony, dostane je rovnou.
     */
    // Newsletter posílá `unsubscribeLink`, e-maily z oprávněného zájmu
    // (košík, recenze, pokles ceny) `unsubscribe_url` — obojí je odkaz
    // s podepsaným tokenem, který umí GET i jednoklikový POST.
    const unsubscribeSource = (notification.data ?? {}) as Record<string, unknown>
    const unsubscribeLink = [unsubscribeSource.unsubscribeLink, unsubscribeSource.unsubscribe_url]
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .find(Boolean) ?? ""

    const unsubscribeHeaders =
      unsubscribeLink && /^https?:\/\//i.test(unsubscribeLink)
        ? {
            headers: {
              "List-Unsubscribe": `<${unsubscribeLink}>`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          }
        : {}

    const commonOptions = {
      from: this.options.from,
      to: [notification.to],
      subject:
        typeof providedSubject === "string" && providedSubject.trim().length
          ? providedSubject
          : ownTexts?.subject?.trim() ||
            this.getTemplateSubject(notification.template as Templates, emailLocale),
      // Odesílá se z noreply adresy — bez Reply-To by odpověď zákazníka skončila
      // v prázdnu. Výchozí je adresa majitelka (CONTACT_EMAIL), kterou e-maily
      // nabízejí i v textu; kontaktní formulář posílá vlastní (zákazníkovu).
      replyTo:
        typeof providedReplyTo === "string" && providedReplyTo.trim().length
          ? providedReplyTo.trim()
          : CONTACT_EMAIL,
      ...(resendTags.length ? { tags: resendTags } : {}),
      ...unsubscribeHeaders,
    }

    const buildEmailOptions = (
      data: unknown,
      withAttachments: boolean
    ): CreateEmailOptions => {
      const files =
        withAttachments && attachments.length
          ? {
              attachments: attachments.map(({ filename, url }) => ({
                filename,
                path: url,
              })),
            }
          : {}
      return typeof template === "string"
        ? { ...commonOptions, ...files, html: template }
        : {
            ...commonOptions,
            ...files,
            react: withEmailLocale(
              withEmailLegalFacts(withEmailTextOverrides(template(data), textOverrides), legalFacts),
              emailLocale
            ),
          }
    }

    const emailOptions = buildEmailOptions(templateData, true)

    /*
     * Strop se kontroluje až tady, po vykreslení: kdyby šablona spadla, má
     * se to dozvědět jako chyba šablony, ne jako vyčerpaná kvóta.
     */
    const jeVarovani = Boolean(
      (notification.data as Record<string, unknown> | undefined)?.[ZNACKA_VAROVANI]
    )
    const kvota = this.denniKvota()
    this.kvotaStav = proDen(this.kvotaStav, new Date())

    const rozhodnuti = rozhodniOKvote(this.kvotaStav, kvota, jeVarovani)

    if (rozhodnuti !== "posli") {
      if (rozhodnuti === "posliVarovani") {
        this.kvotaStav.varovaniOdeslano = true
        this.kvotaStav.odeslano += 1
        await this.posliVarovaniOKvote(kvota)
      }

      const duvod =
        `Denní strop ${kvota} e-mailů je vyčerpaný (den ${this.kvotaStav.den} UTC). ` +
        "Zpráva se neodeslala; po půlnoci UTC ji jde poslat znovu."

      this.logger.error(
        `[resend] E-mail "${notification.template}" na ${notification.to} neodešel: ${duvod}`
      )
      throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, duvod)
    }

    let data: { id: string } | null = null
    let error: unknown = null

    try {
      // Odkazy, které šablona staví až při vykreslení (uvnitř `send`), do
      // země jazyka e-mailu — lib/storefront-url `withStorefrontCountry`.
      const response = await withStorefrontCountry(
        emailLocale,
        () => this.posliCele(emailOptions),
        linkCountry
      )
      data = response.data
      error = response.error
    } catch (thrown) {
      // The SDK throws on transport-level problems (DNS, timeout, aborted
      // connection) instead of returning an `error`, and those used to escape
      // this method unlabelled.
      error = thrown
    }

    /*
     * Příloha nesmí shodit celý e-mail. Když Resend zprávu s přílohami
     * odmítne (např. soubor nejde stáhnout), odejde ještě jednou bez nich —
     * šablona dostane `attachments_failed: true` a místo „v příloze" ukáže
     * odkazy. Potvrzení objednávky bez PDF je lepší než žádné potvrzení.
     */
    if ((error || !data) && attachments.length && shouldRetryWithoutAttachments(error)) {
      this.logger.warn(
        `[resend] E-mail "${notification.template}" na ${notification.to} s přílohami ` +
          `(${attachments.map((attachment) => attachment.filename).join(", ")}) neprošel: ` +
          `${describeResendError(error)} — posílám ho znovu bez příloh, s odkazy.`
      )
      const retryData = {
        ...((templateData as Record<string, unknown> | undefined) ?? {}),
        attachments_failed: true,
      }
      try {
        const response = await withStorefrontCountry(
          emailLocale,
          () => this.posliCele(buildEmailOptions(retryData, false)),
          linkCountry
        )
        data = response.data
        error = response.error
      } catch (thrown) {
        error = thrown
      }
    }

    if (error || !data) {
      const detail = describeResendError(error)

      // Logged with everything needed to tell a Resend problem (bad API key,
      // unverified domain, rate limit) apart from ours (bad template data).
      this.logger.error(
        `[resend] Nepodařilo se odeslat e-mail "${notification.template}" na ${notification.to}: ${detail}`
      )

      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        `Resend odmítl e-mail "${notification.template}" pro ${notification.to}: ${detail}`
      )
    }

    this.kvotaStav.odeslano += 1

    return { id: data.id }
  }
}

export default ResendNotificationProviderService
