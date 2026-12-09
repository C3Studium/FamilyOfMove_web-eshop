import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { buildCommissionConfirmation } from "../lib/potvrzeni-zakazky"
import { isPersonalPickupOrder } from "../lib/personal-pickup"
import {
  customerName,
  formatDate,
  formatMoney,
  orderLink,
  orderNumber,
  sendCustomerEmail,
} from "../lib/customer-email"
import { balancePaymentUrl } from "../lib/balance-payment-link"
import { emailLineItems } from "../lib/email-items"
import { captureCoveredByBalanceMail } from "../lib/balance-settlement"
import { isAutoCancelledClaim } from "../lib/claims/auto-cancel"
import { withdrawalUrlFor } from "../lib/claims/withdrawal-link"
import { refundHistoryOf, toNumber } from "../lib/claims/refund-rules"
import { lineQuantityOf } from "../lib/order-quantity"
import { isServiceLine } from "../lib/packaging-lines"
import { VOUCHER_LINE_KEYS } from "../lib/voucher"
import {
  DOBIRKA_PROVIDER_ID,
  epsilonFor,
  isPayLaterPaymentProvider,
  toAmount,
} from "../lib/ship-gate"
import { ensureMadeToOrderInvoices } from "../lib/idoklad-invoice"
import { commissionImageOf } from "../lib/made-to-order/commission-line"
import { localizedCommissionTitle } from "../lib/made-to-order/commission-title-i18n"
import {
  emailLocaleOf,
  localizedLineTitle,
  piecesLabel,
  pick,
  type EmailLocale,
} from "../lib/email-locale"
import { commissionMoney } from "../lib/made-to-order/commission-money"
import { listCommissionsOfOrder } from "../lib/made-to-order/orders-of"
import {
  commissionPaymentsText,
  splitCommissionPayments,
} from "../lib/commission-breakdown"
import { getLegalFacts, getMerchantSettings } from "../lib/merchant-settings"
import { cpCarrierName, cpTrackingUrl } from "../lib/parcel-tracking/carrier"
import { MADE_TO_ORDER_MODULE } from "../modules/made-to-order"
import type MadeToOrderModuleService from "../modules/made-to-order/service"
import { RETURN_REQUEST_MODULE } from "../modules/return-request"
import type ReturnRequestModuleService from "../modules/return-request/service"

/**
 * The customer lifecycle e-mails (WorkflowPlan.md §16).
 *
 * Twelve Czech templates existed in this repo and none of them were ever sent.
 * A customer paid and heard nothing; their order shipped and they heard
 * nothing; they owed a balance and got no link, because the event that should
 * have sent it — `made-to-order.balance-requested` — had no subscriber at all.
 * This file is what makes the shop talk.
 *
 * Every handler is idempotent through its §16 dedupe key, because event
 * delivery is at-least-once and a duplicate here lands in somebody's inbox.
 *
 * ## What deliberately does *not* send
 *
 * Anything claiming delivery without a real signal, and reminders of any kind
 * (D4 — the balance flow is manual, the system only ever notifies *her*).
 *
 * („Připravujeme" for an ordinary order used to be on this list; it now sends
 * when the merchant moves the order into the „working" stage — see
 * onMerchantStageChanged.)
 */

const ORDER_FIELDS = [
  "id",
  "display_id",
  "email",
  "currency_code",
  "total",
  "metadata",
  "items.*",
  // Přeložený název výrobku (lib/email-locale, `product.metadata.title_xx`).
  "items.product.metadata",
  "customer.first_name",
  "customer.last_name",
  "shipping_address.first_name",
  "shipping_address.last_name",
  // Jazyk e-mailu, když objednávka nemá `metadata.locale` (starší objednávky).
  "shipping_address.country_code",
  "billing_address.country_code",
  "shipping_methods.name",
  "shipping_methods.data",
]

const loadOrder = async (container: SubscriberArgs["container"], orderId: string) => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: ORDER_FIELDS,
    filters: { id: orderId },
  })
  return (data[0] as any) ?? null
}

const common = (order: any) => ({
  customerName: customerName(order),
  orderNumber: orderNumber(order),
  orderLink: orderLink(order),
})

/**
 * Texty, které se skládají tady (ne v šabloně) — v jazyce objednávky
 * (lib/email-locale). Šablona je zobrazí, jak přijdou, takže česká věta by
 * se ve slovenském e-mailu objevila doslova.
 */
const TEXTS = {
  cardOrTransfer: {
    cs: "Platební karta nebo převod",
    sk: "Platobná karta alebo prevod",
    pl: "Karta płatnicza lub przelew",
    de: "Karte oder Überweisung",
    en: "Card or bank transfer",
  },
  confirmTime: {
    cs: "Platba se obvykle potvrdí do několika minut.",
    sk: "Platba sa zvyčajne potvrdí do niekoľkých minút.",
    pl: "Płatność jest zwykle potwierdzana w ciągu kilku minut.",
    de: "Die Zahlung wird in der Regel innerhalb weniger Minuten bestätigt.",
    en: "Payments are usually confirmed within a few minutes.",
  },
  balance: { cs: "Doplatek", sk: "Doplatok", pl: "Dopłata", de: "Restzahlung", en: "Balance payment" },
  cod: { cs: "Dobírka", sk: "Dobierka", pl: "Za pobraniem", de: "Nachnahme", en: "Cash on delivery" },
  payOnSite: {
    cs: "Platba na místě",
    sk: "Platba na mieste",
    pl: "Płatność na miejscu",
    de: "Zahlung vor Ort",
    en: "Payment on collection",
  },
  online: {
    cs: "Online platba",
    sk: "Online platba",
    pl: "Płatność online",
    de: "Online-Zahlung",
    en: "Online payment",
  },
  refundMethod: {
    cs: "Zpět na účet, ze kterého platba přišla",
    sk: "Späť na účet, z ktorého platba prišla",
    pl: "Z powrotem na konto, z którego wpłynęła płatność",
    de: "Zurück auf das Konto, von dem die Zahlung kam",
    en: "Back to the account the payment came from",
  },
  refundTime: {
    cs: "Peníze se obvykle vrátí do několika pracovních dnů.",
    sk: "Peniaze sa zvyčajne vrátia do niekoľkých pracovných dní.",
    pl: "Pieniądze wracają zwykle w ciągu kilku dni roboczych.",
    de: "Das Geld ist in der Regel innerhalb weniger Werktage zurück.",
    en: "The money usually arrives back within a few working days.",
  },
  returnMethod: {
    cs: "Zásilka na adresu provozovny",
    sk: "Zásielka na adresu provozovny",
    pl: "Przesyłka na adres pracowni",
    de: "Paket an die Adresse der Werkstatt",
    en: "Parcel sent to the studio address",
  },
  pickupLocation: {
    cs: "Dílna Demo Shop, Město",
    sk: "Dielňa Demo Shop, Město",
    pl: "Pracownia Demo Shop, Město",
    de: "Werkstatt Demo Shop, Město",
    en: "Demo Shop studio, Město",
  },
} satisfies Record<string, Record<EmailLocale, string>>

/** Název výrobku řádku v jazyce e-mailu (snímek řádku je český). */
const itemTitle = (item: any, locale: EmailLocale): string =>
  localizedLineTitle(item, locale) || item?.title || ""

/**
 * Náhledový obrázek zakázky = obrázek objednaného produktu (ne fotka, kterou
 * poslal sám zákazník). Dřív se do e-mailů tahala „nejnovější sdílená fotka",
 * jenže viditelné jsou i zákazníkovy vlastní zprávy → vracela se zpátky jeho
 * fotka. Bereme náhled položky zakázky, jinak první položky.
 */
const commissionProductImage = (
  order: any,
  productionOrder?: { line_item_id?: string | null; line_title?: string | null } | null
): string | null => commissionImageOf(order, productionOrder ?? null)

/**
 * Zakázka, které e-mail patří (zakázka = položka, § 0c): podle
 * `production_order_id` z eventu; bez něj první živá zakázka objednávky
 * (legacy eventy). Null u běžné objednávky.
 */
const commissionFor = async (
  container: SubscriberArgs["container"],
  orderId: string,
  productionOrderId?: string | null
): Promise<any | null> => {
  try {
    const commissions = await listCommissionsOfOrder(container, orderId)
    if (!commissions.length) return null
    if (productionOrderId) {
      return commissions.find((commission) => commission.id === productionOrderId) ?? null
    }
    return commissions.find((commission) => commission.stage !== "cancelled") ?? commissions[0]
  } catch {
    return null
  }
}

/**
 * #2 „Platba přijata".
 *
 * Skipped when the capture happened within five minutes of the order being
 * placed: the confirmation e-mail already said „děkujeme za objednávku", and a
 * second mail a few seconds later saying „děkujeme za platbu" reads like a
 * system with a stutter. It only earns its place when the money arrives
 * *later* than the order — a balance, a retried card, a bank transfer.
 */
const onPaymentCaptured = async ({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) => {
  if (!data?.id) {
    return
  }
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  const { data: payments } = await query.graph({
    entity: "payment",
    fields: [
      "id",
      "amount",
      "currency_code",
      "captured_at",
      "provider_id",
      "payment_collection.id",
      "payment_collection.metadata",
      "payment_collection.order.id",
      "payment_collection.order.created_at",
    ],
    filters: { id: data.id },
  })
  const payment = payments[0] as any
  const orderRef = payment?.payment_collection?.order
  if (!orderRef?.id) {
    return
  }

  const placedAt = new Date(orderRef.created_at).getTime()
  const capturedAt = new Date(payment.captured_at ?? Date.now()).getTime()
  if (Number.isFinite(placedAt) && capturedAt - placedAt < 5 * 60 * 1000) {
    return
  }

  // Doplatek zakázky má vlastní e-mail „Doplatek přijat" (onBalancePaid na
  // `made-to-order.balance-paid`). Zachycení, které k němu patří — ruční
  // „Zaplaceno na místě" (kolekce s `offline_method`) i doplatek z brány
  // (zaplacená žádost na tutéž kolekci) — by tu poslalo druhé „Platba přijata",
  // u hotovosti navíc s nepravdivým „Online platba". Pravidlo v
  // lib/balance-settlement.captureCoveredByBalanceMail. Fail-open: když se
  // žádosti nenačtou, e-mail raději odejde (dvojí < žádný).
  try {
    const madeToOrder = container.resolve<MadeToOrderModuleService>(
      MADE_TO_ORDER_MODULE
    )
    // Všechny zakázky objednávky (jedna na položku) — doplatek kterékoli z nich.
    const productionOrders = (await madeToOrder.listProductionOrders({
      order_id: orderRef.id,
    } as never)) as any[]
    const balanceRequests = productionOrders.length
      ? ((await madeToOrder.listProductionPaymentRequests({
          production_order_id: productionOrders.map((productionOrder) => productionOrder.id),
        } as never)) as any[])
      : []
    if (captureCoveredByBalanceMail(payment, balanceRequests)) {
      container
        .resolve(ContainerRegistrationKeys.LOGGER)
        .info(
          `[emails] Přeskakuji payment-received pro objednávku ${orderRef.id} — doplatek zakázky má vlastní e-mail (balance-paid).`
        )
      return
    }
  } catch {
    // Kontrola selhala — e-mail pošleme tak jako tak.
  }

  const order = await loadOrder(container, orderRef.id)
  if (!order) {
    return
  }
  const locale = emailLocaleOf(order)

  await sendCustomerEmail(container, {
    template: "payment-received",
    to: order.email,
    key: `payment-received:${payment.id}`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      paymentAmount: formatMoney(payment.amount, payment.currency_code, locale),
      /*
       * Způsob platby podle poskytovatele, ne natvrdo „Online platba":
       * u osobního odběru zapisuje peníze majitelka tlačítkem „Objednávka
       * zaplacena" (hotovost nebo převod u pultu) a dobírku vybere pošta —
       * ani jedno online neproběhlo a e-mail to tvrdit nesmí.
       */
      paymentMethod: capturedPaymentMethod(payment?.provider_id, locale),
      /* Za co platba byla (lib/email-items) — bez výpisu e-mail potvrzoval
         peníze a nechával zákazníka hádat, které objednávky se týkají. */
      paidFor: emailLineItems(order, locale),
    },
  })
}

/**
 * #4 „Prosíme o doplatek" — the dead event, finally subscribed.
 *
 * `made-to-order.balance-requested` has been emitted at two places in the
 * actions route since the module was written, with nothing listening. Every
 * customer who was asked for a balance was asked by hand, or not at all.
 */
const onBalanceRequested = async ({
  event: { data },
  container,
}: SubscriberArgs<{
  order_id: string
  payment_request_id: string
  /**
   * Set only by „Poslat připomínku" — a per-click token that makes the reminder
   * a genuinely new e-mail instead of a duplicate of the first výzva. The first
   * výzva carries none, so its key stays `paylink:{request}`; a redelivery of
   * the same reminder event carries the same token and is still deduped.
   */
  reminder_token?: string
}>) => {
  if (!data?.order_id || !data?.payment_request_id) {
    return
  }

  const madeToOrder = container.resolve<MadeToOrderModuleService>(
    MADE_TO_ORDER_MODULE
  )
  const [request] = (await madeToOrder.listProductionPaymentRequests({
    id: data.payment_request_id,
  } as never)) as any[]

  const order = await loadOrder(container, data.order_id)
  if (!order || !request) {
    return
  }
  // Zakázka, jejíž doplatek to je (zakázka = položka): název do e-mailu,
  // vlastní podepsaný odkaz.
  const production = await commissionFor(container, order.id, request.production_order_id)

  // Co už proběhlo: kolik je zaplaceno zálohou + zálohová (první) faktura. Ať
  // doplatkový e-mail ukáže „co a za co se platilo" a přiloží odkaz na fakturu.
  const siblingRequests = (await madeToOrder
    .listProductionPaymentRequests({
      production_order_id: request.production_order_id,
    } as never)
    .catch(() => [])) as any[]
  const depositPaid = siblingRequests
    .filter((r) => r.type === "deposit" && r.status === "paid")
    .reduce((sum, r) => sum + Number(r.amount ?? 0), 0)
  const meta = (order.metadata ?? {}) as Record<string, unknown>
  const depositInvoiceUrl =
    typeof meta.idoklad_invoice_pdf_url === "string"
      ? meta.idoklad_invoice_pdf_url
      : null
  const depositInvoiceNumber =
    typeof meta.idoklad_invoice_number === "string"
      ? meta.idoklad_invoice_number
      : null
  const locale = emailLocaleOf(order)

  await sendCustomerEmail(container, {
    template: "payment-pending",
    to: order.email,
    // Keyed on the request so at-least-once delivery never doubles the first
    // výzva. „Poslat připomínku" passes a per-click token, so a reminder is a
    // new e-mail (same link) rather than a silently-dropped duplicate.
    key: data.reminder_token
      ? `paylink:${request.id}:${data.reminder_token}`
      : `paylink:${request.id}`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      paymentAmount: formatMoney(request.amount, request.currency_code, locale),
      paymentMethod: pick(locale, TEXTS.cardOrTransfer),
      // The link she generated, or the signed one (per zakázka) that works from any inbox.
      paymentLink:
        request.payment_url ||
        balancePaymentUrl(order.id, request.production_order_id) ||
        orderLink(order),
      estimatedConfirmationTime: pick(locale, TEXTS.confirmTime),
      // Název a obrázek objednaného produktu TÉTO zakázky (ne fotka od zákazníka).
      productTitle: localizedCommissionTitle(order, production, locale),
      makingPhotoUrl: commissionProductImage(order, production),
      // Co už je zaplaceno (záloha) a první faktura — ať je jasné, co a za co.
      depositPaid:
        depositPaid > 0
          ? formatMoney(depositPaid, request.currency_code, locale)
          : null,
      depositInvoiceUrl,
      depositInvoiceNumber,
    },
  })
}

/** #10 „Doplatek přijat". */
const onBalancePaid = async ({
  event: { data },
  container,
}: SubscriberArgs<{
  order_id: string
  payment_request_id: string
  amount?: number
  currency_code?: string
}>) => {
  if (!data?.order_id || !data?.payment_request_id) {
    return
  }
  const order = await loadOrder(container, data.order_id)
  if (!order) {
    return
  }
  const locale = emailLocaleOf(order)

  // Rozpis záloha · doplatek · příplatek · celkem (14. 10. 2026) — samotné
  // „Částka 3 775 Kč" neříkalo, že v ní je příplatek a že záloha už je
  // zaplacená. Fail-soft: bez rozpisu odejde e-mail s částkou jako dřív.
  let commissionPayments: ReturnType<typeof commissionPaymentsText> | null = null
  let production: any | null = null
  try {
    const madeToOrder = container.resolve<MadeToOrderModuleService>(MADE_TO_ORDER_MODULE)
    // Zakázka z eventu (zakázka = položka); staré eventy bez ní → první živá.
    production = await commissionFor(container, order.id, (data as any).production_order_id)
    if (production) {
      const requests = (await madeToOrder.listProductionPaymentRequests({
        production_order_id: production.id,
      } as never)) as any[]
      const meta = (order.metadata ?? {}) as Record<string, unknown>
      commissionPayments = commissionPaymentsText(
        splitCommissionPayments({ requests, surcharge: production.surcharge }),
        (amount) => formatMoney(amount, order.currency_code, locale),
        typeof meta.idoklad_invoice_number === "string" ? meta.idoklad_invoice_number : null
      )
    }
  } catch {
    commissionPayments = null
  }

  await sendCustomerEmail(container, {
    template: "payment-received",
    to: order.email,
    key: `balpaid:${data.payment_request_id}`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      paymentAmount: formatMoney(data.amount, data.currency_code, locale),
      paymentMethod: (() => {
        const nazev = production ? localizedCommissionTitle(order, production, locale) : null
        const doplatek = pick(locale, TEXTS.balance)
        return nazev ? `${doplatek} — ${nazev}` : doplatek
      })(),
      /*
       * Za co doplatek byl: TEN kus, ne celá objednávka (zakázka = položka),
       * s fotkou objednaného produktu. Bez částky schválně — řádek položky
       * by nesl cenu kusu, zatímco rozpis pod ním mluví o záloze, doplatku
       * a příplatku; dvě různá čísla u jedné věci jen pletou.
       */
      paidFor: production
        ? (() => {
            const nazev = localizedCommissionTitle(order, production, locale)
            return nazev
              ? [{ title: nazev, thumbnail: commissionProductImage(order, production) }]
              : emailLineItems(order, locale)
          })()
        : emailLineItems(order, locale),
      commissionPayments,
    },
  })

  // Doplatková faktura (povinná jako záloha) — teď je doplatek zaplacený.
  // Idempotentní; chyba fakturace nesmí shodit potvrzovací e-mail.
  await ensureMadeToOrderInvoices(container, data.order_id).catch(() => undefined)
}

/* Sdílené pravidlo: po výměně dopravy u zakázky zůstává v datech metody
   starý příznak odběru, a zákazník by pak dostal e-mail o vyzvednutí
   u pultu místo o zásilce. */
const isPickupOrder = (order: any): boolean => isPersonalPickupOrder(order)

/**
 * Co na objednávce ještě není zaplacené — `0`, když je vyrovnaná.
 *
 * Součet přes platební kolekce (částka − zachyceno), zrušené a neúspěšné
 * vynechané, stejně jako je počítá brána odeslání. Tady se z toho stává jedna
 * věta v e-mailu, takže nepřesnost na haléře se zahodí přes `epsilonFor`.
 */
const pickupOutstanding = async (
  container: SubscriberArgs["container"],
  orderId: string
): Promise<number> => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "currency_code",
      "payment_collections.status",
      "payment_collections.amount",
      "payment_collections.captured_amount",
    ],
    filters: { id: orderId },
  })
  const order = (data[0] as any) ?? null
  if (!order) {
    return 0
  }
  const due = ((order.payment_collections ?? []) as any[])
    .filter(
      (collection: any) =>
        !["canceled", "failed"].includes(String(collection?.status ?? ""))
    )
    .reduce(
      (sum: number, collection: any) =>
        sum + (toAmount(collection?.amount) - toAmount(collection?.captured_amount)),
      0
    )

  return due > epsilonFor(order.currency_code) ? due : 0
}

/** Čím zákazník zaplatil — do e-mailu „Platba přijata" (v jazyce objednávky). */
const capturedPaymentMethod = (providerId?: string | null, locale: EmailLocale = "cs"): string => {
  const id = String(providerId ?? "")
  if (id === DOBIRKA_PROVIDER_ID) return pick(locale, TEXTS.cod)
  if (isPayLaterPaymentProvider(id)) return pick(locale, TEXTS.payOnSite)
  return pick(locale, TEXTS.online)
}

/**
 * Dopravce + sledování do e-mailu „předáno dopravci" (docs/sledovani-zasilek.md §3).
 *
 * Číslo zásilky je `order.metadata.cp_label_tracking` (razítko label route);
 * odkaz vede na Track & Trace ČP, ale JEN když číslo je — bez něj e-mail
 * odejde bez tlačítka, nikdy s odkazem do prázdna (§16). Název dopravce
 * podle služby (`NB` Balíkovna / `DR` Do ruky), jinak název dopravní metody.
 * Sdílené pro obě cesty k „odesláno" (změna fáze i nativní shipment), ať
 * zákazník dostane totéž bez ohledu na to, která doběhla první.
 */
const shipmentTracking = (
  order: any,
  fallback?: { number?: string | null; url?: string | null }
) => {
  const method = (order.shipping_methods || [])[0]
  const fromMeta =
    typeof (order.metadata as any)?.cp_label_tracking === "string"
      ? ((order.metadata as any).cp_label_tracking as string).trim()
      : ""
  const trackingNumber = fromMeta || (fallback?.number ?? "")
  return {
    carrierName: cpCarrierName(method?.data?.service_code, method?.name ?? ""),
    trackingNumber,
    trackingLink: fromMeta ? cpTrackingUrl(fromMeta) : (fallback?.url ?? ""),
  }
}

const loadFulfillmentOrder = async (
  container: SubscriberArgs["container"],
  fulfillmentId: string
) => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: fulfillments } = await query.graph({
    entity: "fulfillment",
    fields: [
      "id",
      "order.id",
      "data",
      "labels.tracking_number",
      "labels.tracking_url",
    ],
    filters: { id: fulfillmentId },
  })
  const fulfillment = fulfillments[0] as any
  const orderId = fulfillment?.order?.id
  if (!orderId) {
    return { fulfillment: null, order: null }
  }
  return { fulfillment, order: await loadOrder(container, orderId) }
}

/**
 * #11 „Objednávka odeslána" — and for personal pickup „Připraveno k vyzvednutí".
 *
 * The tracking CTA is included **only when a tracking number exists**. §16 is
 * explicit: no tracking means the e-mail goes without the button, never with a
 * link that goes nowhere. In record-only carrier mode there is never one.
 *
 * A pickup order's shipment being created means she has packed it — the goods
 * are *ready*, not handed over, so the customer is invited to collect. The
 * handover itself is `delivery.created` below.
 */
const onShipmentCreated = async ({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) => {
  if (!data?.id) {
    return
  }
  const { fulfillment, order } = await loadFulfillmentOrder(container, data.id)
  if (!fulfillment || !order) {
    return
  }

  // Osobní odběr: vytvoření zásilky = okamžik vyzvednutí (`completePersonalPickup`
  // podá + odešle naráz). „Připraveno k vyzvednutí" se posílá dřív, při přechodu
  // do „K odeslání" (viz onMerchantStageChanged). Tady už zákazník zboží má →
  // „Objekty jsou u vás".
  // Odkaz „Odstoupit od smlouvy" (§ 1830a OZ) — host bez účtu ho jinde nemá.
  // Prázdný u čisté zakázky (§ 1837 písm. d) a zrušené objednávky.
  const withdrawalUrl = await withdrawalUrlFor(container, order.id)

  if (isPickupOrder(order)) {
    await sendCustomerEmail(container, {
      template: "order-delivered",
      to: order.email,
      key: `ship:${fulfillment.id}`,
      orderId: order.id,
      locale: emailLocaleOf(order),
      data: { ...common(order), withdrawalUrl },
    })
    return
  }

  const label = (fulfillment.labels || [])[0]

  await sendCustomerEmail(container, {
    template: "order-shipment",
    to: order.email,
    // Klíč na OBJEDNÁVKU (ne fulfillment) — sdílený s „Označit jako odeslané"
    // (onMerchantStageChanged fáze shipped), ať zákazník nedostane „odesláno"
    // dvakrát, když se objednávka označí za odeslanou A zároveň vznikne nativní
    // zásilka.
    key: `ship:${order.id}`,
    orderId: order.id,
    locale: emailLocaleOf(order),
    data: {
      ...common(order),
      // Číslo z metadat objednávky, jinak ze štítku fulfillmentu; bez obojího
      // odejde e-mail bez řádku dopravce i bez tlačítka — nic se nevymýšlí.
      ...shipmentTracking(order, {
        number: label?.tracking_number,
        url: label?.tracking_url,
      }),
      withdrawalUrl,
    },
  })
}

/**
 * „Objekty jsou u vás" — sent when the fulfillment is marked as delivered,
 * which for a pickup order is the actual handover. Only pickup orders: a
 * courier delivery is announced by the carrier, and a second mail from us
 * claiming the same thing would be noise (§16).
 */
const onDeliveryCreated = async ({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) => {
  if (!data?.id) {
    return
  }
  const { fulfillment, order } = await loadFulfillmentOrder(container, data.id)
  if (!fulfillment || !order || !isPickupOrder(order)) {
    return
  }

  await sendCustomerEmail(container, {
    template: "order-delivered",
    to: order.email,
    key: `deliver:${fulfillment.id}`,
    orderId: order.id,
    locale: emailLocaleOf(order),
    // Převzetím začíná 14denní lhůta — odkaz „Odstoupit od smlouvy" (§ 1830a).
    data: {
      ...common(order),
      withdrawalUrl: await withdrawalUrlFor(container, order.id),
    },
  })
}

/**
 * #15 „Objednávka zrušena".
 *
 * O penězích mluví jen tehdy, když je refundace OPRAVDU zapsaná
 * (`refund_history`) — šablona dřív slibovala „vrátíme do 3–5 dnů" i u
 * nezaplacené dobírky. Pojistka v `lib/claims/money` navíc zrušení s
 * nevyrovnanými penězi vůbec nepustí, takže zrušená objednávka buď nic
 * neplatila, nebo má vše vrácené.
 */
const onOrderCanceled = async ({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) => {
  if (!data?.id) {
    return
  }
  const order = await loadOrder(container, data.id)
  if (!order) {
    return
  }

  // Auto-zrušení z žádosti (§13.1): zákazník už dostal „Objednávka zrušena"
  // jako `return-approved` s `nothingToReturn` — druhý e-mail o téže události
  // by byl šum. Poznává se podle žádosti vyřízené serverem (decision_note).
  const claims = (await container
    .resolve<ReturnRequestModuleService>(RETURN_REQUEST_MODULE)
    .listReturnRequests({ order_id: order.id } as never)
    .catch(() => [])) as any[]
  if (claims.some((claim) => isAutoCancelledClaim(claim))) {
    container
      .resolve(ContainerRegistrationKeys.LOGGER)
      .info(
        `[emails] Přeskakuji order-cancelled pro objednávku ${order.id} — zrušeno automaticky ze žádosti (zákazník má return-approved).`
      )
    return
  }

  const refunded = refundHistoryOf(order).reduce(
    (sum, entry) => sum + toNumber(entry.amount),
    0
  )
  const locale = emailLocaleOf(order)

  await sendCustomerEmail(container, {
    template: "order-cancelled",
    to: order.email,
    key: `cancel:${order.id}`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      refundRecorded: refunded > 0,
      ...(refunded > 0
        ? { refundAmount: formatMoney(refunded, order.currency_code, locale) }
        : {}),
    },
  })
}

/**
 * #16 „Vracíme peníze".
 *
 * §16 collapses „refund started" and „refund completed" into one mail on
 * purpose: a ComGate refund is a single step, so two e-mails would describe a
 * process that does not exist.
 */
const onPaymentRefunded = async ({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) => {
  if (!data?.id) {
    return
  }
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  const { data: payments } = await query.graph({
    entity: "payment",
    fields: [
      "id",
      "amount",
      "currency_code",
      "refunds.amount",
      "payment_collection.order.id",
    ],
    filters: { id: data.id },
  })
  const payment = payments[0] as any
  const orderId = payment?.payment_collection?.order?.id
  if (!orderId) {
    return
  }

  const order = await loadOrder(container, orderId)
  if (!order) {
    return
  }

  // Refundace z modulu „Reklamace a zrušení" posílá vlastní e-mail (potvrzení
  // o vyřízení / „vracíme peníze"), a to JEDEN. Modul zapíše stopu do
  // `refund_history` ještě PŘED refundací, takže poslední položka s
  // `return_request_id` a čerstvým časem znamená: tohle je ta refundace, mlč.
  const history = refundHistoryOf(order)
  const last = history[history.length - 1]
  if (last?.return_request_id && last.refunded_at) {
    const age = Date.now() - new Date(last.refunded_at).getTime()
    if (Number.isFinite(age) && Math.abs(age) < 10 * 60 * 1000) {
      container
        .resolve(ContainerRegistrationKeys.LOGGER)
        .info(
          `[emails] Přeskakuji payment-refunded pro objednávku ${order.id} — refundace z modulu reklamací (${last.return_request_id}) má vlastní e-mail.`
        )
      return
    }
  }

  const refunded = (payment.refunds || []).reduce(
    (sum: number, refund: any) => sum + toNumber(refund?.amount),
    0
  )
  const locale = emailLocaleOf(order)

  await sendCustomerEmail(container, {
    template: "payment-refunded",
    to: order.email,
    key: `refund:${payment.id}`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      refundAmount: formatMoney(refunded, payment.currency_code, locale),
      originalPaymentAmount: formatMoney(payment.amount, payment.currency_code, locale),
      /* Čeho se peníze týkají. Není to výpis vráceného zboží — tahle
         refundace může být částečná a šablona to tak i pojmenuje. */
      paidFor: emailLineItems(order, locale),
      refundMethod: pick(locale, TEXTS.refundMethod),
      estimatedRefundTime: pick(locale, TEXTS.refundTime),
    },
  })
}

/**
 * Peníze a termín zakázky do e-mailů o výrobě: domluvená cena (vč. příplatku),
 * zaplaceno, zbývá a předpokládané dokončení. Fail-soft — bez nich e-mail
 * odejde i tak, jen bez řádků s čísly.
 */
const commissionFacts = async (
  container: SubscriberArgs["container"],
  production: any | null,
  currencyCode: string,
  locale: EmailLocale = "cs"
) => {
  try {
    if (!production) return null
    const madeToOrder = container.resolve<MadeToOrderModuleService>(MADE_TO_ORDER_MODULE)
    const requests = (await madeToOrder.listProductionPaymentRequests({
      production_order_id: production.id,
    } as never)) as any[]
    // Peníze ZA POLOŽKU (zakázka = položka): bez dopravy/balného, které první
    // zakázka nese za objednávku — ty zákazník uvidí v doplatku.
    const money = commissionMoney(production, requests)
    const total = money.item_total + money.surcharge
    return {
      totalPrice: total > 0 ? formatMoney(total, currencyCode, locale) : null,
      depositPaid:
        money.deposit_paid > 0 ? formatMoney(money.deposit_paid, currencyCode, locale) : null,
      balanceDue:
        money.item_outstanding > 0.005
          ? formatMoney(money.item_outstanding, currencyCode, locale)
          : null,
      estimatedCompletion: production.estimated_completion_at
        ? formatDate(production.estimated_completion_at, locale)
        : null,
    }
  } catch {
    return null
  }
}

/**
 * Název položky zakázky (bez balného), pro řádek „Zakázka" v e-mailu —
 * v jazyce objednávky (překlad z `product.metadata`, jinak český snímek).
 */
const commissionTitle = (
  order: any,
  production?: any | null,
  locale: EmailLocale = "cs"
): string | null => localizedCommissionTitle(order, production ?? null, locale)

/**
 * #6 „Zadání je potvrzené" — potvrzení zadání zakázky. Dřív sem šel
 * „Výroba začíná" (order-processing), i když výroba ještě neběžela; ten teď
 * chodí až při „Začít výrobu" — synchronně z akce (Z3,
 * lib/made-to-order/start-production), ne odsud. 14. 10. / 20. 10. 2026.
 */
const onSpecificationConfirmed = async ({
  event: { data },
  container,
}: SubscriberArgs<{ order_id: string; production_order_id: string }>) => {
  if (!data?.order_id) {
    return
  }
  const order = await loadOrder(container, data.order_id)
  if (!order) {
    return
  }
  const production = await commissionFor(container, order.id, data.production_order_id)
  const locale = emailLocaleOf(order)
  const facts = await commissionFacts(container, production, order.currency_code, locale)

  await sendCustomerEmail(container, {
    template: "commission-confirmed",
    to: order.email,
    key: `spec-ok:${data.production_order_id ?? order.id}`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      ...(facts ?? {}),
      productTitle: commissionTitle(order, production, locale),
      productImageUrl: commissionProductImage(order, production),
    },
  })
}

/*
 * „Zakázka je ve výrobě" (Z3, LEGAL_AUDIT.md § 0) tu od 20. 10. 2026 NENÍ.
 * Zahájení výroby platí od toho e-mailu, takže se posílá SYNCHRONNĚ v akci
 * `start_production` (lib/made-to-order/start-production) a při selhání se
 * výroba nezahájí. Event `made-to-order.production-started` dál chodí (pro
 * majitelku / další odběratele), ale zákaznický e-mail na něm viset nesmí —
 * šel by podruhé a bez záruky, že odešel.
 */

/**
 * „K zakázce přibyl příplatek" — only ever her click on „Informovat o příplatku".
 * D4 holds: nothing tells the customer about a price change on its own. The
 * per-click `token` makes each deliberate send a real e-mail, while a redelivery
 * of the same event (same token) stays deduped.
 */
const onSurchargeNotified = async ({
  event: { data },
  container,
}: SubscriberArgs<{
  order_id: string
  production_order_id?: string
  surcharge: number
  outstanding: number
  reason?: string | null
  token?: string
}>) => {
  if (!data?.order_id) {
    return
  }
  const order = await loadOrder(container, data.order_id)
  if (!order) {
    return
  }
  const production = await commissionFor(container, order.id, data.production_order_id)
  const locale = emailLocaleOf(order)
  await sendCustomerEmail(container, {
    // Písemné potvrzení příplatku dohodnutého jinou cestou (telefon/e-mail) —
    // ne oznámení ceny z čista jasna. Viz `emails/surcharge-confirmed`.
    template: "surcharge-confirmed",
    to: order.email,
    key: `surcharge:${data.production_order_id ?? order.id}:${
      data.token ?? data.surcharge
    }`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      productTitle: commissionTitle(order, production, locale),
      surchargeAmount: formatMoney(data.surcharge, order.currency_code, locale),
      newBalance: formatMoney(data.outstanding, order.currency_code, locale),
      // Důvod píše majitelka v adminu česky — zůstává, jak ho napsala.
      reason: data.reason?.trim() || undefined,
    },
  })
}

/**
 * „Výroba se protáhne" — only ever her click on „Oznámit zpoždění" (the
 * announce_delay admin action). D4 holds: the system never decides a delay
 * on its own, it only delivers the one she announced.
 */
const onDelayAnnounced = async ({
  event: { data },
  container,
}: SubscriberArgs<{
  order_id: string
  production_order_id: string
  original_completion_at?: string | null
  new_completion_at: string
  reason?: string | null
}>) => {
  if (!data?.order_id || !data?.new_completion_at) {
    return
  }
  const order = await loadOrder(container, data.order_id)
  if (!order) {
    return
  }
  const production = await commissionFor(container, order.id, data.production_order_id)
  const locale = emailLocaleOf(order)
  const title = localizedCommissionTitle(order, production, locale)

  await sendCustomerEmail(container, {
    template: "order-delayed",
    to: order.email,
    // Keyed on the new date: announcing the same slip twice sends once, a
    // second slip to a *different* date is genuinely new information.
    key: `delay:${data.production_order_id}:${data.new_completion_at.slice(0, 10)}`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      // Tlačítko u zakázky (Přehled → Zakázky) = zpoždění zakázky, ne celé objednávky.
      isCommission: true,
      ...(title ? { delayedItems: [title] } : {}),
      ...(data.original_completion_at
        ? { originalDeliveryDate: formatDate(data.original_completion_at, locale) }
        : {}),
      newDeliveryDate: formatDate(data.new_completion_at, locale),
      // Důvod zpoždění píše majitelka česky — jde, jak ho napsala.
      ...(data.reason ? { delayReason: data.reason } : {}),
    },
  })
}

/**
 * „Vrácení schváleno" — hangs off the native return being created. Customers
 * have no self-service returns here; a return exists because she agreed to
 * one with the customer, so its creation *is* the approval, and the e-mail
 * carries the address the objects should travel to.
 */
const onReturnRequested = async ({
  event: { data },
  container,
}: SubscriberArgs<{ order_id: string; return_id: string }>) => {
  if (!data?.order_id || !data?.return_id) {
    return
  }
  const order = await loadOrder(container, data.order_id)
  if (!order) {
    return
  }

  // Pojistka proti dvojímu e-mailu: je-li k objednávce ROZHODNUTÁ žádost z modulu
  // „Vrácení" (ta už poslala vlastní return-approved / return-rejected), nativní
  // Medusa return by poslal druhý. Tehdy tenhle e-mail přeskočíme. Fail-open:
  // když kontrola selže, e-mail raději pošleme (dvojí e-mail < žádný e-mail).
  try {
    const returnRequests = container.resolve<ReturnRequestModuleService>(
      RETURN_REQUEST_MODULE
    )
    const decided = (await returnRequests.listReturnRequests({
      order_id: data.order_id,
      status: ["approved", "received", "resolved", "rejected"],
    } as never)) as any[]
    if (decided.length) {
      container
        .resolve(ContainerRegistrationKeys.LOGGER)
        .info(
          `[emails] Přeskakuji nativní return-approved pro objednávku ${data.order_id} — modul Vrácení už rozhodl a e-mail poslal.`
        )
      return
    }
  } catch {
    // Kontrola selhala — e-mail pošleme tak jako tak.
  }

  // Which objects are coming back, by name — return items point at order line
  // items. Best-effort: a return with no resolvable items just omits the row.
  const locale = emailLocaleOf(order)
  let approvedItems = ""
  try {
    const query = container.resolve(ContainerRegistrationKeys.QUERY)
    const { data: returns } = await query.graph({
      entity: "return",
      // `return_item.quantity` je BigNumber sloupec — číslo i `raw_quantity`
      // (objekt), ať „(N ks)" nezmizí, když přijde objekt (lib/order-quantity).
      fields: ["id", "display_id", "items.item_id", "items.quantity", "items.raw_quantity"],
      filters: { id: data.return_id },
    })
    const returnRow = returns[0] as any
    const byId = new Map(
      (order.items || []).map((item: any) => [item.id, item])
    )
    approvedItems = (returnRow?.items || [])
      .map((returnItem: any) => {
        const item = byId.get(returnItem.item_id) as any
        if (!item) {
          return null
        }
        const quantity = lineQuantityOf(returnItem)
        return quantity > 1
          ? `${itemTitle(item, locale)} (${quantity} ${piecesLabel(locale)})`
          : itemTitle(item, locale)
      })
      .filter(Boolean)
      .join(", ")
  } catch {
    // The e-mail is still worth sending without the item list.
  }

  // Adresa pro vrácení z nastavení obchodu (Nastavení → Reklamace), ne natvrdo.
  const settings = await getMerchantSettings(container).catch(() => null)

  await sendCustomerEmail(container, {
    template: "return-approved",
    to: order.email,
    key: `return-approved:${data.return_id}`,
    orderId: order.id,
    locale,
    data: {
      ...common(order),
      ...(approvedItems ? { approvedItems } : {}),
      resolution: "refund",
      goodsReturnRequired: true,
      returnMethod: pick(locale, TEXTS.returnMethod),
      // Adresa a pokyny z nastavení obchodu jsou česky (píše je majitelka).
      returnAddress:
        settings?.return_address || "Demo Shop\nUlice 1\n100 00 Praha",
      ...(settings?.return_instructions?.trim()
        ? { returnInstructions: settings.return_instructions.trim() }
        : {}),
    },
  })
}

/**
 * „Objednávka je připravená k odeslání" — merchant přesune objednávku do fáze
 * „K odeslání" (zabaleno, čeká na předání dopravci). Mezikrok mezi potvrzením a
 * odesláním, který u běžného zboží chyběl. NEposílá se u:
 *  - osobního odběru (má „k vyzvednutí" na shipment.created);
 *
 * Od 17. 11. 2026 (přání majitelky) má objednávka jednu řadu e-mailů:
 *  - běžné zboží: přijata → připravujeme → zabaleno → odesláno;
 *  - se zakázkou (čistou i smíšenou): přijata → zadání potvrzeno → ve výrobě
 *    → výroba hotová → zabaleno → odesláno. „Připravujeme" se u ní
 *    neposílá — lidé u smíšené objednávky čekají na všechno najednou a
 *    roli „začínáme" hraje potvrzení zadání. „Zabaleno" chodí i u čisté
 *    zakázky: „výroba hotová" ještě neznamená, že je balík nachystaný.
 */
const onMerchantStageChanged = async ({
  event: { data },
  container,
}: SubscriberArgs<{ order_id: string; stage: string }>) => {
  if (
    (data?.stage !== "shipping" &&
      data?.stage !== "working" &&
      data?.stage !== "shipped") ||
    !data?.order_id
  ) {
    return
  }
  const order = await loadOrder(container, data.order_id)
  if (!order) {
    return
  }
  const locale = emailLocaleOf(order)

  // „Připravujeme" — běžná skladová objednávka vstoupila do fáze „working"
  // (merchantská fáze s popiskem „Připravujeme", zabalení před předáním).
  // Mezikrok mezi potvrzením a „připraveno k odeslání", který u běžného zboží
  // chyběl.
  if (data.stage === "working") {
    // Objednávka se zakázkou (i smíšená) má „začínáme" přes potvrzení zadání
    // (to ji taky posune do „working"); generický „připravujeme" by dubloval.
    const hasCommission = ((order.items || []) as any[]).some(
      (item: any) => !isServiceLine(item) && Boolean((item?.metadata as any)?.made_to_order)
    )
    if (hasCommission) {
      return
    }

    await sendCustomerEmail(container, {
      template: "order-preparing",
      to: order.email,
      // At-least-once: klíč na objednávku, ať návrat do „Připravujeme"
      // (např. z „payment_problem") neposílá znovu.
      key: `working:${order.id}`,
      orderId: order.id,
      locale,
      data: { ...common(order) },
    })
    return
  }

  // „Označit jako odeslané" (fáze → shipped) = e-mail „odesláno" zákazníkovi.
  // „Odesláno" je teď lehká akce (jen stav + e-mail, bez Medusa zásilky/štítku),
  // takže e-mail visí na změně fáze, ne na shipment.created. Osobní odběr
  // přeskakujeme — ten má vlastní tok (připraveno k vyzvednutí / máte u sebe).
  // Dedupe klíč `ship:${order.id}` je SDÍLENÝ s onShipmentCreated, takže pozdní
  // nativní zásilka nepošle „odesláno" podruhé.
  if (data.stage === "shipped") {
    if (isPickupOrder(order)) {
      return
    }
    // Odkaz „Sledovat zásilku" na Track & Trace ČP — jen když číslo zásilky
    // existuje (štítek); sledování zásilek na něj navazuje (sledovani-zasilek.md §3).
    await sendCustomerEmail(container, {
      template: "order-shipment",
      to: order.email,
      key: `ship:${order.id}`,
      orderId: order.id,
      locale,
      data: {
        ...common(order),
        ...shipmentTracking(order),
        // Odkaz „Odstoupit od smlouvy" (§ 1830a OZ), stejně jako na shipment.created.
        withdrawalUrl: await withdrawalUrlFor(container, order.id),
      },
    })
    return
  }

  // Osobní odběr má vlastní e-mail „připraveno k vyzvednutí" (zákazník si má
  // přijít). Posílá se právě tady, ve chvíli, kdy je objednávka připravená —
  // ne až při vyzvednutí. (Při vyzvednutí jde „máte u sebe", viz onShipmentCreated.)
  if (isPickupOrder(order)) {
    // Provozovna je na adrese sídla — tak to říkají i obchodní podmínky a stránka
    // Doprava („vyzvednout osobně v provozovně na adrese {{seller.address}}"),
    // proto právní údaj z administrace. Bez něj zůstává dosavadní adresa:
    // e-mail „přijďte si" bez adresy by byl k ničemu.
    const { facts } = await getLegalFacts(container)
    /*
     * Kolik zbývá zaplatit. U osobního odběru se platí až na místě (platba
     * „zaplatíte při vyzvednutí" se jen autorizuje), takže pozvánka „přijďte
     * si" musí říct i s čím přijít — jinak zákazník dorazí bez peněz a
     * hotovost ani převod nemá jak připravit (přání majitelky 30. 10. 2026).
     */
    const outstanding = await pickupOutstanding(container, order.id)
    await sendCustomerEmail(container, {
      template: "order-ready-pickup",
      to: order.email,
      key: `ready-pickup:${order.id}`,
      orderId: order.id,
      locale,
      data: {
        ...common(order),
        pickupLocation: pick(locale, TEXTS.pickupLocation),
        pickupAddress: facts["seller.address"] || "Ulice 1, 100 00 Praha",
        readyDate: formatDate(new Date(), locale),
        /*
         * Vytištěný dárkový poukaz se jen vyzvedává (31. 10. 2026) — kartičku
         * dává majitelka do ruky v dílně. Zákazník, který si ho koupil, žádný
         * e-mail s kódem nedostane (ten chodí jen u elektronického), takže
         * tohle je jediná zpráva, která mu řekne, že je objednávka vyřízená
         * a poukaz čeká. Bez téhle věty by četl obecné „zboží je zabalené".
         */
        printedVoucher: ((order.items ?? []) as any[]).some(
          (item) => (item?.metadata as any)?.[VOUCHER_LINE_KEYS.kind] === "physical"
        ),
        amountDue: outstanding
          ? formatMoney(outstanding, order.currency_code, locale)
          : null,
        // Číslo účtu jen když ho majitelka v Právních údajích vyplnila —
        // e-mail nesmí poslat peníze na účet, který neexistuje (§16).
        bankAccount: facts["bank.account"] || null,
      },
    })
    return
  }

  // „Zabaleno" chodí u každé zásilky, i u čisté zakázky (17. 11. 2026).
  await sendCustomerEmail(container, {
    template: "order-ready",
    to: order.email,
    // At-least-once: klíč na objednávku, ať návrat do „K odeslání" neposílá znovu.
    key: `ready:${order.id}`,
    orderId: order.id,
    locale,
    data: { ...common(order) },
  })
}

/**
 * „Vaše zakázka je hotová" — dokončení výroby na zakázku (complete_production).
 * Doplatek zůstává RUČNÍ (tlačítko); u nezaplaceného zůstatku e-mail napoví, že
 * výzva k doplacení přijde. Přiloží nejnovější sdílenou fotku, pokud nějaká je.
 */
const onProductionCompleted = async ({
  event: { data },
  container,
}: SubscriberArgs<{
  order_id: string
  production_order_id?: string
  fully_paid?: boolean
  outstanding?: number
}>) => {
  if (!data?.order_id) {
    return
  }
  const order = await loadOrder(container, data.order_id)
  if (!order) {
    return
  }

  const fullyPaid = data.fully_paid !== false
  const outstanding =
    typeof data.outstanding === "number" ? data.outstanding : 0
  const production = await commissionFor(container, order.id, data.production_order_id)
  const locale = emailLocaleOf(order)

  /*
   * Závěrečné potvrzení zakázky v příloze.
   *
   * Dokument se vyrobí znovu, takže nese stav, ve kterém zakázka skutečně
   * končí — dohodnutý příplatek i posunutý termín. Původní potvrzení se tím
   * NEPŘEPÍŠE: úložiště ukládá pod pevný klíč jen shodný obsah, a jakmile se
   * obsah liší, vznikne verze vedle (název nese otisk). Zákazník tak má
   * obojí — co bylo sjednáno na začátku i čím to skončilo — a to je přesně
   * to, co se u změny smlouvy dokládá.
   *
   * Selhání nesmí zastavit e-mail: „zakázka je hotová" je zpráva, na kterou
   * zákazník čeká, a příloha je k ní bonus.
   */
  let contract: { filename: string; url: string } | null = null
  try {
    const built = await buildCommissionConfirmation(container, order.id, {
      productionOrderId: data.production_order_id ?? production?.id ?? null,
    })
    contract = built.attachment
  } catch (error) {
    container
      .resolve(ContainerRegistrationKeys.LOGGER)
      .warn(
        `[zakázka hotová] Závěrečné potvrzení k objednávce ${order.id} se nepodařilo vyrobit: ${
          error instanceof Error ? error.message : String(error)
        } — e-mail jde bez něj.`
      )
  }

  await sendCustomerEmail(container, {
    template: "commission-completed",
    to: order.email,
    key: `mto-done:${data.production_order_id ?? order.id}`,
    orderId: order.id,
    ...(contract ? { attachments: [contract] } : {}),
    locale,
    data: {
      ...common(order),
      /* Šablona podle toho může říct, že je potvrzení v příloze. */
      contractAttached: Boolean(contract),
      fullyPaid,
      balanceDue:
        !fullyPaid && outstanding > 0
          ? formatMoney(outstanding, order.currency_code, locale)
          : null,
      // Název a obrázek objednaného produktu TÉTO zakázky (ne fotka od zákazníka).
      productTitle: commissionTitle(order, production, locale),
      makingPhotoUrl: commissionProductImage(order, production),
    },
  })
}

const handlers: Record<string, (args: SubscriberArgs<any>) => Promise<void>> = {
  "payment.captured": onPaymentCaptured,
  "made-to-order.balance-requested": onBalanceRequested,
  "made-to-order.balance-paid": onBalancePaid,
  "made-to-order.specification-confirmed": onSpecificationConfirmed,
  "made-to-order.production-completed": onProductionCompleted,
  "made-to-order.surcharge-notified": onSurchargeNotified,
  "made-to-order.delay-announced": onDelayAnnounced,
  "merchant-order.stage-changed": onMerchantStageChanged,
  "shipment.created": onShipmentCreated,
  "delivery.created": onDeliveryCreated,
  "order.canceled": onOrderCanceled,
  "order.return_requested": onReturnRequested,
  "payment.refunded": onPaymentRefunded,
}

export default async function customerEmails(args: SubscriberArgs<any>) {
  const handler = handlers[args.event.name]
  if (handler) {
    await handler(args)
  }
}

export const config: SubscriberConfig = {
  event: [
    "payment.captured",
    "made-to-order.balance-requested",
    "made-to-order.balance-paid",
    "made-to-order.specification-confirmed",
    "made-to-order.production-completed",
    "made-to-order.surcharge-notified",
    "made-to-order.delay-announced",
    "merchant-order.stage-changed",
    "shipment.created",
    "delivery.created",
    "order.canceled",
    "order.return_requested",
    "payment.refunded",
  ],
}
