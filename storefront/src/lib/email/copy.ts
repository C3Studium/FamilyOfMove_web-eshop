/**
 * Texty šablon, které jdou upravit v administraci → Emaily (15. 11. 2026).
 *
 * Šablona → její objekt `COPY` (texty po jazycích). Upravuje se jen čeština
 * a jen textová pole; funkce (např. skloňování) zůstávají v kódu. Šablony
 * bez `COPY` (souhrny pro majitelku) tu nejsou — u nich jde upravit
 * jen předmět.
 *
 * Seznam odpovídá souborům `emails/*.tsx` s `export const COPY`.
 */
import type { Localized } from "./shared/email-locale"
import { COPY as COPY_BUNDLE_PUBLISHED } from "./templates/bundle-published"
import { COPY as COPY_COURSE_MESSAGE } from "./templates/course-message"
import { COPY as COPY_COURSE_PAYMENT_EXPIRED } from "./templates/course-payment-expired"
import { COPY as COPY_COURSE_REMINDER } from "./templates/course-reminder"
import { COPY as COPY_COURSE_REQUEST } from "./templates/course-request"
import { COPY as COPY_COURSE_RESERVATION_CANCELLED } from "./templates/course-reservation-cancelled"
import { COPY as COPY_COURSE_RESERVATION_CONFIRMED } from "./templates/course-reservation-confirmed"
import { COPY as COPY_COURSE_TERM_CANCELLED } from "./templates/course-term-cancelled"
import { COPY as COPY_COURSE_WAITLIST_SPOT } from "./templates/course-waitlist-spot"
import { COPY as COPY_PROMOTIONAL } from "./templates/promotional"
import { COPY as COPY_ABANDONED_CART } from "./templates/abandoned-cart"
import { COPY as COPY_ACCOUNT_DELETED } from "./templates/account-deleted"
import { COPY as COPY_COMMISSION_CANCELLED } from "./templates/commission-cancelled"
import { COPY as COPY_COMMISSION_COMPLETED } from "./templates/commission-completed"
import { COPY as COPY_COMMISSION_CONFIRMED } from "./templates/commission-confirmed"
import { COPY as COPY_COMMISSION_INQUIRY_RECEIVED } from "./templates/commission-inquiry-received"
import { COPY as COPY_COMMISSION_MESSAGE } from "./templates/commission-message"
import { COPY as COPY_COMMISSION_PRICE_AGREED } from "./templates/commission-price-agreed"
import { COPY as COPY_CONTACT_RECEIVED } from "./templates/contact-received"
import { COPY as COPY_PARCEL_REGISTERED } from "./templates/parcel-registered"
import { COPY as COPY_WITHDRAWAL_RECEIVED } from "./templates/withdrawal-received"
import { COPY as COPY_ACCOUNT_INACTIVE } from "./templates/account-inactive"
import { COPY as COPY_REVIEW_HIDDEN } from "./templates/review-hidden"
import { COPY as COPY_CONTRACT_RESENT } from "./templates/contract-resent"
import { COPY as COPY_EMAIL_VERIFICATION } from "./templates/email-verification"
import { COPY as COPY_GIFT_VOUCHER } from "./templates/gift-voucher"
import { COPY as COPY_GIFT_VOUCHER_PAYMENT } from "./templates/gift-voucher-payment"
import { COPY as COPY_INVOICE_ISSUED } from "./templates/invoice-issued"
import { COPY as COPY_LOYALTY_CODE } from "./templates/loyalty-code"
import { COPY as COPY_NEWSLETTER_SIGNUP } from "./templates/newsletter-signup"
import { COPY as COPY_NEWSLETTER_UNSUBSCRIBE } from "./templates/newsletter-unsubscribe"
import { COPY as COPY_NEWSLETTER_WELCOME } from "./templates/newsletter-welcome"
import { COPY as COPY_ORDER_CANCELLED } from "./templates/order-cancelled"
import { COPY as COPY_ORDER_DELAYED } from "./templates/order-delayed"
import { COPY as COPY_ORDER_DELIVERED } from "./templates/order-delivered"
import { COPY as COPY_ORDER_EDITED } from "./templates/order-edited"
import { COPY as COPY_ORDER_PLACED } from "./templates/order-placed"
import { COPY as COPY_ORDER_PREPARING } from "./templates/order-preparing"
import { COPY as COPY_ORDER_PROCESSING } from "./templates/order-processing"
import { COPY as COPY_ORDER_READY } from "./templates/order-ready"
import { COPY as COPY_ORDER_READY_PICKUP } from "./templates/order-ready-pickup"
import { COPY as COPY_ORDER_REFUNDED } from "./templates/order-refunded"
import { COPY as COPY_ORDER_REVIEW } from "./templates/order-review"
import { COPY as COPY_ORDER_SHIPMENT } from "./templates/order-shipment"
import { COPY as COPY_PASSWORD_RESET } from "./templates/password-reset"
import { COPY as COPY_PAYMENT_FAILED } from "./templates/payment-failed"
import { COPY as COPY_PAYMENT_PENDING } from "./templates/payment-pending"
import { COPY as COPY_PAYMENT_RECEIVED } from "./templates/payment-received"
import { COPY as COPY_PAYMENT_REFUNDED } from "./templates/payment-refunded"
import { COPY as COPY_PRICE_DROP } from "./templates/price-drop"
import { COPY as COPY_PRODUCTION_STARTED } from "./templates/production-started"
import { COPY as COPY_REFUND_REQUEST } from "./templates/refund-request"
import { COPY as COPY_RESTOCK } from "./templates/restock"
import { COPY as COPY_RETURN_APPROVED } from "./templates/return-approved"
import { COPY as COPY_RETURN_RECEIVED } from "./templates/return-received"
import { COPY as COPY_RETURN_REJECTED } from "./templates/return-rejected"
import { COPY as COPY_RETURN_RESOLVED } from "./templates/return-resolved"
import { COPY as COPY_SURCHARGE_CONFIRMED } from "./templates/surcharge-confirmed"
import { COPY as COPY_SURCHARGE_NOTICE } from "./templates/surcharge-notice"
import { COPY as COPY_WELCOME } from "./templates/welcome"

export const EMAIL_COPY: Record<string, Localized<Record<string, unknown>>> = {
  "abandoned-cart": COPY_ABANDONED_CART as unknown as Localized<Record<string, unknown>>,
  "account-deleted": COPY_ACCOUNT_DELETED as unknown as Localized<Record<string, unknown>>,
  "commission-cancelled": COPY_COMMISSION_CANCELLED as unknown as Localized<Record<string, unknown>>,
  "commission-completed": COPY_COMMISSION_COMPLETED as unknown as Localized<Record<string, unknown>>,
  "commission-confirmed": COPY_COMMISSION_CONFIRMED as unknown as Localized<Record<string, unknown>>,
  "commission-inquiry-received": COPY_COMMISSION_INQUIRY_RECEIVED as unknown as Localized<Record<string, unknown>>,
  "commission-message": COPY_COMMISSION_MESSAGE as unknown as Localized<Record<string, unknown>>,
  "commission-price-agreed": COPY_COMMISSION_PRICE_AGREED as unknown as Localized<Record<string, unknown>>,
  "contact-received": COPY_CONTACT_RECEIVED as unknown as Localized<Record<string, unknown>>,
  "parcel-registered": COPY_PARCEL_REGISTERED as unknown as Localized<Record<string, unknown>>,
  "withdrawal-received": COPY_WITHDRAWAL_RECEIVED as unknown as Localized<Record<string, unknown>>,
  "account-inactive": COPY_ACCOUNT_INACTIVE as unknown as Localized<Record<string, unknown>>,
  "review-hidden": COPY_REVIEW_HIDDEN as unknown as Localized<Record<string, unknown>>,
  "contract-resent": COPY_CONTRACT_RESENT as unknown as Localized<Record<string, unknown>>,
  "email-verification": COPY_EMAIL_VERIFICATION as unknown as Localized<Record<string, unknown>>,
  "gift-voucher": COPY_GIFT_VOUCHER as unknown as Localized<Record<string, unknown>>,
  "gift-voucher-payment": COPY_GIFT_VOUCHER_PAYMENT as unknown as Localized<Record<string, unknown>>,
  "invoice-issued": COPY_INVOICE_ISSUED as unknown as Localized<Record<string, unknown>>,
  "loyalty-code": COPY_LOYALTY_CODE as unknown as Localized<Record<string, unknown>>,
  "newsletter-signup": COPY_NEWSLETTER_SIGNUP as unknown as Localized<Record<string, unknown>>,
  "newsletter-unsubscribe": COPY_NEWSLETTER_UNSUBSCRIBE as unknown as Localized<Record<string, unknown>>,
  "newsletter-welcome": COPY_NEWSLETTER_WELCOME as unknown as Localized<Record<string, unknown>>,
  "order-cancelled": COPY_ORDER_CANCELLED as unknown as Localized<Record<string, unknown>>,
  "order-delayed": COPY_ORDER_DELAYED as unknown as Localized<Record<string, unknown>>,
  "order-delivered": COPY_ORDER_DELIVERED as unknown as Localized<Record<string, unknown>>,
  "order-edited": COPY_ORDER_EDITED as unknown as Localized<Record<string, unknown>>,
  "order-placed": COPY_ORDER_PLACED as unknown as Localized<Record<string, unknown>>,
  "order-preparing": COPY_ORDER_PREPARING as unknown as Localized<Record<string, unknown>>,
  "order-processing": COPY_ORDER_PROCESSING as unknown as Localized<Record<string, unknown>>,
  "order-ready": COPY_ORDER_READY as unknown as Localized<Record<string, unknown>>,
  "order-ready-pickup": COPY_ORDER_READY_PICKUP as unknown as Localized<Record<string, unknown>>,
  "order-refunded": COPY_ORDER_REFUNDED as unknown as Localized<Record<string, unknown>>,
  "order-review": COPY_ORDER_REVIEW as unknown as Localized<Record<string, unknown>>,
  "order-shipment": COPY_ORDER_SHIPMENT as unknown as Localized<Record<string, unknown>>,
  "password-reset": COPY_PASSWORD_RESET as unknown as Localized<Record<string, unknown>>,
  "payment-failed": COPY_PAYMENT_FAILED as unknown as Localized<Record<string, unknown>>,
  "payment-pending": COPY_PAYMENT_PENDING as unknown as Localized<Record<string, unknown>>,
  "payment-received": COPY_PAYMENT_RECEIVED as unknown as Localized<Record<string, unknown>>,
  "payment-refunded": COPY_PAYMENT_REFUNDED as unknown as Localized<Record<string, unknown>>,
  "price-drop": COPY_PRICE_DROP as unknown as Localized<Record<string, unknown>>,
  "production-started": COPY_PRODUCTION_STARTED as unknown as Localized<Record<string, unknown>>,
  "refund-request": COPY_REFUND_REQUEST as unknown as Localized<Record<string, unknown>>,
  "variant-restock": COPY_RESTOCK as unknown as Localized<Record<string, unknown>>,
  "return-approved": COPY_RETURN_APPROVED as unknown as Localized<Record<string, unknown>>,
  "return-received": COPY_RETURN_RECEIVED as unknown as Localized<Record<string, unknown>>,
  "return-rejected": COPY_RETURN_REJECTED as unknown as Localized<Record<string, unknown>>,
  "return-resolved": COPY_RETURN_RESOLVED as unknown as Localized<Record<string, unknown>>,
  "surcharge-confirmed": COPY_SURCHARGE_CONFIRMED as unknown as Localized<Record<string, unknown>>,
  "surcharge-notice": COPY_SURCHARGE_NOTICE as unknown as Localized<Record<string, unknown>>,
  "welcome": COPY_WELCOME as unknown as Localized<Record<string, unknown>>,
  "bundle-published": COPY_BUNDLE_PUBLISHED as unknown as Localized<Record<string, unknown>>,
  "course-message": COPY_COURSE_MESSAGE as unknown as Localized<Record<string, unknown>>,
  "course-payment-expired": COPY_COURSE_PAYMENT_EXPIRED as unknown as Localized<Record<string, unknown>>,
  "course-reminder": COPY_COURSE_REMINDER as unknown as Localized<Record<string, unknown>>,
  "course-request": COPY_COURSE_REQUEST as unknown as Localized<Record<string, unknown>>,
  "course-reservation-cancelled": COPY_COURSE_RESERVATION_CANCELLED as unknown as Localized<Record<string, unknown>>,
  "course-reservation-confirmed": COPY_COURSE_RESERVATION_CONFIRMED as unknown as Localized<Record<string, unknown>>,
  "course-term-cancelled": COPY_COURSE_TERM_CANCELLED as unknown as Localized<Record<string, unknown>>,
  "course-waitlist-spot": COPY_COURSE_WAITLIST_SPOT as unknown as Localized<Record<string, unknown>>,
  "promotional": COPY_PROMOTIONAL as unknown as Localized<Record<string, unknown>>,
}
