/**
 * Registr e-mailových šablon — id šablony → vykreslení (5. 12. 2026).
 *
 * Id jsou TATÁŽ, která backend posílá v `createNotifications({ template })`
 * (dřív `Templates` v `backend/src/modules/resend/service.ts`). Soubory
 * v `templates/`, které tu nejsou (delivery-failed, password-changed,
 * email-change, sign-in-notification, account-change, address-added,
 * payment-cancelled, newsletter-blocks), jsou navržené, ale nic je neposílá —
 * důvody u `EmailTemplates` v backendu. Zaregistrovat je = přidat řádek sem.
 *
 * `preview` = výchozí export šablony s ukázkovými daty (náhled v administraci
 * → Emaily, porovnání vykreslení).
 */
import type * as React from "react"
import orderPlacedEmailPreview, { orderPlacedEmail } from "./templates/order-placed"
import userInvitedEmailPreview, { userInvitedEmail } from "./templates/user-invited"
import passwordResetEmailPreview, { passwordResetEmail } from "./templates/password-reset"
import emailVerificationEmailPreview, { emailVerificationEmail } from "./templates/email-verification"
import variantRestockEmailPreview, { variantRestockEmail } from "./templates/restock"
import abandonedCartEmailPreview, { abandonedCartEmail } from "./templates/abandoned-cart"
import merchantNotificationEmailPreview, { merchantNotificationEmail } from "./templates/merchant-notification"
import merchantDailySummaryEmailPreview, { merchantDailySummaryEmail } from "./templates/merchant-daily-summary"
import merchantWeeklySummaryEmailPreview, { merchantWeeklySummaryEmail } from "./templates/merchant-weekly-summary"
import PaymentReceivedEmailPreview, { PaymentReceivedEmail } from "./templates/payment-received"
import PaymentFailedEmailPreview, { PaymentFailedEmail } from "./templates/payment-failed"
import PaymentPendingEmailPreview, { PaymentPendingEmail } from "./templates/payment-pending"
import PaymentRefundedEmailPreview, { PaymentRefundedEmail } from "./templates/payment-refunded"
import OrderShipmentEmailPreview, { OrderShipmentEmail } from "./templates/order-shipment"
import OrderCancelledEmailPreview, { OrderCancelledEmail } from "./templates/order-cancelled"
import OrderProcessingEmailPreview, { OrderProcessingEmail } from "./templates/order-processing"
import OrderPreparingEmailPreview, { OrderPreparingEmail } from "./templates/order-preparing"
import OrderReadyEmailPreview, { OrderReadyEmail } from "./templates/order-ready"
import OrderEditedEmailPreview, { OrderEditedEmail } from "./templates/order-edited"
import CommissionCompletedEmailPreview, { CommissionCompletedEmail } from "./templates/commission-completed"
import CommissionConfirmedEmailPreview, { CommissionConfirmedEmail } from "./templates/commission-confirmed"
import ProductionStartedEmailPreview, { ProductionStartedEmail } from "./templates/production-started"
import CommissionCancelledEmailPreview, { CommissionCancelledEmail } from "./templates/commission-cancelled"
import OrderRefundedEmailPreview, { OrderRefundedEmail } from "./templates/order-refunded"
import OrderReviewEmailPreview, { OrderReviewEmail } from "./templates/order-review"
import OrderReadyPickupEmailPreview, { OrderReadyPickupEmail } from "./templates/order-ready-pickup"
import OrderDeliveredEmailPreview, { OrderDeliveredEmail } from "./templates/order-delivered"
import OrderDelayedEmailPreview, { OrderDelayedEmail } from "./templates/order-delayed"
import WelcomeEmailPreview, { WelcomeEmail } from "./templates/welcome"
import AccountDeletedEmailPreview, { AccountDeletedEmail } from "./templates/account-deleted"
import ReturnApprovedEmailPreview, { ReturnApprovedEmail } from "./templates/return-approved"
import NewsletterSignupEmailPreview, { NewsletterSignupEmail } from "./templates/newsletter-signup"
import NewsletterUnsubscribeEmailPreview, { NewsletterUnsubscribeEmail } from "./templates/newsletter-unsubscribe"
import NewsletterWelcomeEmailPreview, { NewsletterWelcomeEmail } from "./templates/newsletter-welcome"
import PromotionalEmailPreview, { PromotionalEmail } from "./templates/promotional"
import bundlePublishedEmailPreview, { bundlePublishedEmail } from "./templates/bundle-published"
import RefundRequestEmailPreview, { RefundRequestEmail } from "./templates/refund-request"
import ReturnRejectedEmailPreview, { ReturnRejectedEmail } from "./templates/return-rejected"
import ReturnReceivedEmailPreview, { ReturnReceivedEmail } from "./templates/return-received"
import ReturnResolvedEmailPreview, { ReturnResolvedEmail } from "./templates/return-resolved"
import PriceDropEmailPreview, { PriceDropEmail } from "./templates/price-drop"
import InvoiceIssuedEmailPreview, { InvoiceIssuedEmail } from "./templates/invoice-issued"
import ContractResentEmailPreview, { ContractResentEmail } from "./templates/contract-resent"
import SurchargeNoticeEmailPreview, { SurchargeNoticeEmail } from "./templates/surcharge-notice"
import SurchargeConfirmedEmailPreview, { SurchargeConfirmedEmail } from "./templates/surcharge-confirmed"
import CommissionMessageEmailPreview, { CommissionMessageEmail } from "./templates/commission-message"
import CourseReservationConfirmedEmailPreview, { CourseReservationConfirmedEmail } from "./templates/course-reservation-confirmed"
import CourseTermCancelledEmailPreview, { CourseTermCancelledEmail } from "./templates/course-term-cancelled"
import CoursePaymentExpiredEmailPreview, { CoursePaymentExpiredEmail } from "./templates/course-payment-expired"
import CourseReminderEmailPreview, { CourseReminderEmail } from "./templates/course-reminder"
import CourseWaitlistSpotEmailPreview, { CourseWaitlistSpotEmail } from "./templates/course-waitlist-spot"
import CourseReservationCancelledEmailPreview, { CourseReservationCancelledEmail } from "./templates/course-reservation-cancelled"
import CourseRequestEmailPreview, { CourseRequestEmail } from "./templates/course-request"
import CourseMessageEmailPreview, { CourseMessageEmail } from "./templates/course-message"
import CommissionInquiryReceivedEmailPreview, { CommissionInquiryReceivedEmail } from "./templates/commission-inquiry-received"
import ContactReceivedEmailPreview, { ContactReceivedEmail } from "./templates/contact-received"
import WithdrawalReceivedEmailPreview, { WithdrawalReceivedEmail } from "./templates/withdrawal-received"
import AccountInactiveEmailPreview, { AccountInactiveEmail } from "./templates/account-inactive"
import ReviewHiddenEmailPreview, { ReviewHiddenEmail } from "./templates/review-hidden"
import ParcelRegisteredEmailPreview, { ParcelRegisteredEmail } from "./templates/parcel-registered"
import GiftVoucherEmailPreview, { GiftVoucherEmail } from "./templates/gift-voucher"
import GiftVoucherPaymentEmailPreview, { GiftVoucherPaymentEmail } from "./templates/gift-voucher-payment"
import CommissionPriceAgreedEmailPreview, { CommissionPriceAgreedEmail } from "./templates/commission-price-agreed"
import LoyaltyCodeEmailPreview, { LoyaltyCodeEmail } from "./templates/loyalty-code"

export type EmailRenderFn = (props: unknown) => React.ReactNode

export type EmailTemplateEntry = {
  render: EmailRenderFn
  preview: () => React.ReactNode
}

export const EMAIL_TEMPLATES: Record<string, EmailTemplateEntry> = {
  "order-placed": { render: orderPlacedEmail as EmailRenderFn, preview: orderPlacedEmailPreview },
  "user-invited": { render: userInvitedEmail as EmailRenderFn, preview: userInvitedEmailPreview },
  "password-reset": { render: passwordResetEmail as EmailRenderFn, preview: passwordResetEmailPreview },
  "email-verification": { render: emailVerificationEmail as EmailRenderFn, preview: emailVerificationEmailPreview },
  "variant-restock": { render: variantRestockEmail as EmailRenderFn, preview: variantRestockEmailPreview },
  "abandoned-cart": { render: abandonedCartEmail as EmailRenderFn, preview: abandonedCartEmailPreview },
  "merchant-notification": { render: merchantNotificationEmail as EmailRenderFn, preview: merchantNotificationEmailPreview },
  "merchant-daily-summary": { render: merchantDailySummaryEmail as EmailRenderFn, preview: merchantDailySummaryEmailPreview },
  "merchant-weekly-summary": { render: merchantWeeklySummaryEmail as EmailRenderFn, preview: merchantWeeklySummaryEmailPreview },
  "payment-received": { render: PaymentReceivedEmail as EmailRenderFn, preview: PaymentReceivedEmailPreview },
  "payment-failed": { render: PaymentFailedEmail as EmailRenderFn, preview: PaymentFailedEmailPreview },
  "payment-pending": { render: PaymentPendingEmail as EmailRenderFn, preview: PaymentPendingEmailPreview },
  "payment-refunded": { render: PaymentRefundedEmail as EmailRenderFn, preview: PaymentRefundedEmailPreview },
  "order-shipment": { render: OrderShipmentEmail as EmailRenderFn, preview: OrderShipmentEmailPreview },
  "order-cancelled": { render: OrderCancelledEmail as EmailRenderFn, preview: OrderCancelledEmailPreview },
  "order-processing": { render: OrderProcessingEmail as EmailRenderFn, preview: OrderProcessingEmailPreview },
  "order-preparing": { render: OrderPreparingEmail as EmailRenderFn, preview: OrderPreparingEmailPreview },
  "order-ready": { render: OrderReadyEmail as EmailRenderFn, preview: OrderReadyEmailPreview },
  "order-edited": { render: OrderEditedEmail as EmailRenderFn, preview: OrderEditedEmailPreview },
  "commission-completed": { render: CommissionCompletedEmail as EmailRenderFn, preview: CommissionCompletedEmailPreview },
  "commission-confirmed": { render: CommissionConfirmedEmail as EmailRenderFn, preview: CommissionConfirmedEmailPreview },
  "production-started": { render: ProductionStartedEmail as EmailRenderFn, preview: ProductionStartedEmailPreview },
  "commission-cancelled": { render: CommissionCancelledEmail as EmailRenderFn, preview: CommissionCancelledEmailPreview },
  "order-refunded": { render: OrderRefundedEmail as EmailRenderFn, preview: OrderRefundedEmailPreview },
  "order-review": { render: OrderReviewEmail as EmailRenderFn, preview: OrderReviewEmailPreview },
  "order-ready-pickup": { render: OrderReadyPickupEmail as EmailRenderFn, preview: OrderReadyPickupEmailPreview },
  "order-delivered": { render: OrderDeliveredEmail as EmailRenderFn, preview: OrderDeliveredEmailPreview },
  "order-delayed": { render: OrderDelayedEmail as EmailRenderFn, preview: OrderDelayedEmailPreview },
  "welcome": { render: WelcomeEmail as EmailRenderFn, preview: WelcomeEmailPreview },
  "account-deleted": { render: AccountDeletedEmail as EmailRenderFn, preview: AccountDeletedEmailPreview },
  "return-approved": { render: ReturnApprovedEmail as EmailRenderFn, preview: ReturnApprovedEmailPreview },
  "newsletter-signup": { render: NewsletterSignupEmail as EmailRenderFn, preview: NewsletterSignupEmailPreview },
  "newsletter-unsubscribe": { render: NewsletterUnsubscribeEmail as EmailRenderFn, preview: NewsletterUnsubscribeEmailPreview },
  "newsletter-welcome": { render: NewsletterWelcomeEmail as EmailRenderFn, preview: NewsletterWelcomeEmailPreview },
  "promotional": { render: PromotionalEmail as EmailRenderFn, preview: PromotionalEmailPreview },
  "bundle-published": { render: bundlePublishedEmail as EmailRenderFn, preview: bundlePublishedEmailPreview },
  "refund-request": { render: RefundRequestEmail as EmailRenderFn, preview: RefundRequestEmailPreview },
  "return-rejected": { render: ReturnRejectedEmail as EmailRenderFn, preview: ReturnRejectedEmailPreview },
  "return-received": { render: ReturnReceivedEmail as EmailRenderFn, preview: ReturnReceivedEmailPreview },
  "return-resolved": { render: ReturnResolvedEmail as EmailRenderFn, preview: ReturnResolvedEmailPreview },
  "price-drop": { render: PriceDropEmail as EmailRenderFn, preview: PriceDropEmailPreview },
  "invoice-issued": { render: InvoiceIssuedEmail as EmailRenderFn, preview: InvoiceIssuedEmailPreview },
  "contract-resent": { render: ContractResentEmail as EmailRenderFn, preview: ContractResentEmailPreview },
  "surcharge-notice": { render: SurchargeNoticeEmail as EmailRenderFn, preview: SurchargeNoticeEmailPreview },
  "surcharge-confirmed": { render: SurchargeConfirmedEmail as EmailRenderFn, preview: SurchargeConfirmedEmailPreview },
  "commission-message": { render: CommissionMessageEmail as EmailRenderFn, preview: CommissionMessageEmailPreview },
  "course-reservation-confirmed": { render: CourseReservationConfirmedEmail as EmailRenderFn, preview: CourseReservationConfirmedEmailPreview },
  "course-term-cancelled": { render: CourseTermCancelledEmail as EmailRenderFn, preview: CourseTermCancelledEmailPreview },
  "course-payment-expired": { render: CoursePaymentExpiredEmail as EmailRenderFn, preview: CoursePaymentExpiredEmailPreview },
  "course-reminder": { render: CourseReminderEmail as EmailRenderFn, preview: CourseReminderEmailPreview },
  "course-waitlist-spot": { render: CourseWaitlistSpotEmail as EmailRenderFn, preview: CourseWaitlistSpotEmailPreview },
  "course-reservation-cancelled": { render: CourseReservationCancelledEmail as EmailRenderFn, preview: CourseReservationCancelledEmailPreview },
  "course-request": { render: CourseRequestEmail as EmailRenderFn, preview: CourseRequestEmailPreview },
  "course-message": { render: CourseMessageEmail as EmailRenderFn, preview: CourseMessageEmailPreview },
  "commission-inquiry-received": { render: CommissionInquiryReceivedEmail as EmailRenderFn, preview: CommissionInquiryReceivedEmailPreview },
  "contact-received": { render: ContactReceivedEmail as EmailRenderFn, preview: ContactReceivedEmailPreview },
  "withdrawal-received": { render: WithdrawalReceivedEmail as EmailRenderFn, preview: WithdrawalReceivedEmailPreview },
  "account-inactive": { render: AccountInactiveEmail as EmailRenderFn, preview: AccountInactiveEmailPreview },
  "review-hidden": { render: ReviewHiddenEmail as EmailRenderFn, preview: ReviewHiddenEmailPreview },
  "parcel-registered": { render: ParcelRegisteredEmail as EmailRenderFn, preview: ParcelRegisteredEmailPreview },
  "gift-voucher": { render: GiftVoucherEmail as EmailRenderFn, preview: GiftVoucherEmailPreview },
  "gift-voucher-payment": { render: GiftVoucherPaymentEmail as EmailRenderFn, preview: GiftVoucherPaymentEmailPreview },
  "commission-price-agreed": { render: CommissionPriceAgreedEmail as EmailRenderFn, preview: CommissionPriceAgreedEmailPreview },
  "loyalty-code": { render: LoyaltyCodeEmail as EmailRenderFn, preview: LoyaltyCodeEmailPreview },
}

export const EMAIL_TEMPLATE_IDS = Object.keys(EMAIL_TEMPLATES)

export const isEmailTemplate = (template: unknown): template is string =>
  typeof template === "string" && Object.prototype.hasOwnProperty.call(EMAIL_TEMPLATES, template)
