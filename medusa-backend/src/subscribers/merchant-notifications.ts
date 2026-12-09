import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { getLastPaymentStatus } from "@medusajs/medusa/core-flows"
import { notifyMerchant } from "../lib/notify"
import { toNumber } from "../lib/order-quantity"
import { isPaymentProblem } from "../modules/merchant-order/payment-state"
import { isPayLaterPaymentProvider } from "../lib/ship-gate"
import { isServiceLine } from "../lib/packaging-lines"
import { checkAttachmentUrls, type EmailAttachmentRef } from "../lib/legal/order-legal"
import { storeWorkshopSheet } from "../lib/workshop-sheet"
import { ORDER_SUMMARY_FIELDS, buildMerchantOrderSummary } from "../lib/merchant-order-summary"
import { ensureInternationalOrderMethodName } from "../lib/international-shipping"

/**
 * Merchant awareness — the first five notifications of WorkflowPlan.md §15.
 *
 * Until now the admin told her nothing: the bell had no provider behind it and
 * no merchant e-mail existed anywhere. These handlers turn events that already
 * happen into „someone should look at this".
 *
 * Every handler is a *reflection* of an event and changes no state, so they are
 * safe to re-run — and the §15 dedupe key means at-least-once delivery cannot
 * produce a second bell entry.
 *
 * Covered here: #1 new paid order, #3 new commission, #7 balance received,
 * #9 ready to ship, #14 review awaiting approval. The rest arrive with the jobs
 * that detect them (P3, P6, P7, P9).
 */

const formatMoney = (amount: unknown, currencyCode?: string | null): string => {
  // Chybějící částka = pomlčka; jinak BigNumber-safe převod (`{ value }` z
  // query.graph by s naivním Number() dával NaN → „—" u reálné částky).
  if (amount === null || amount === undefined || amount === "") {
    return "—"
  }
  const numeric = toNumber(amount)
  return new Intl.NumberFormat("cs-CZ", {
    style: "currency",
    currency: (currencyCode || "CZK").toUpperCase(),
  }).format(numeric)
}

const customerName = (order: any): string => {
  const first = order?.customer?.first_name || order?.shipping_address?.first_name
  const last = order?.customer?.last_name || order?.shipping_address?.last_name
  const name = [first, last].filter(Boolean).join(" ").trim()
  return name || order?.email || "Zákazník"
}

/**
 * Made-to-order is detected from the payment collection rather than from the
 * `production_order` row, because the subscriber that creates that row listens
 * to the very same `order.placed` event — subscriber ordering is not guaranteed,
 * so reading its output here would be a race.
 */
const isMadeToOrder = (order: any): boolean =>
  (order?.payment_collections || []).some((collection: any) => {
    const lines = collection?.metadata?.production_lines
    return Boolean(collection?.metadata?.made_to_order) && Array.isArray(lines) && lines.length
  })

const pocetPolozek = (count: number) =>
  `${count} ${count === 1 ? "položka" : count >= 2 && count <= 4 ? "položky" : "položek"}`

/**
 * Peníze u zakázky pro e-mail majitelce (14. 10. 2026): „4 500 Kč" samo lhalo —
 * zaplacená je jen záloha. Zaplaceno = platby mimo kolekci doplatku (ta je
 * při objednání otevřená a prázdná), bez zrušených.
 */
export const madeToOrderMoney = (order: any) => {
  const collections = (order?.payment_collections || []) as any[]
  const paid = collections
    .filter((collection) => !collection?.metadata?.made_to_order_balance)
    .flatMap((collection) => collection?.payments ?? [])
    .filter((payment: any) => payment && !payment.canceled_at)
    .reduce((sum: number, payment: any) => sum + toNumber(payment.amount), 0)
  const total = toNumber(order?.total)
  const productLines = ((order?.items || []) as any[]).filter((item) => !isServiceLine(item))
  const productionLines = collections.flatMap((collection) =>
    collection?.metadata?.made_to_order && Array.isArray(collection?.metadata?.production_lines)
      ? collection.metadata.production_lines
      : []
  )
  return {
    paid,
    total,
    outstanding: Math.max(0, Math.round((total - paid) * 100) / 100),
    /** Jen zakázky (žádné běžné zboží vedle) — pak je zaplacené opravdu „záloha". */
    pureCommission: productionLines.length > 0 && productionLines.length >= productLines.length,
  }
}

/**
 * List pro dílnu jako příloha e-mailu — jen když je PDF opravdu ke stažení
 * (https a HEAD projde), jinak prázdné pole. Nikdy nevyhodí: e-mail
 * o objednávce musí odejít i bez listu.
 */
const workshopSheetAttachments = async (
  container: SubscriberArgs<unknown>["container"],
  orderId: string
): Promise<EmailAttachmentRef[]> => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    const stored = await storeWorkshopSheet(container, orderId)
    if (!stored) return []
    if (!/^https:\/\//i.test(stored.url)) {
      logger.warn(
        `[list pro dílnu] PDF objednávky ${orderId} nemá https adresu (úložiště bez veřejné domény) — e-mail odejde bez přílohy.`
      )
      return []
    }
    const { reachable, failed } = await checkAttachmentUrls([stored])
    for (const item of failed) {
      logger.warn(`[list pro dílnu] PDF objednávky ${orderId} není ke stažení (${item.reason}) — e-mail odejde bez přílohy.`)
    }
    return reachable
  } catch (error) {
    logger.error(
      `[list pro dílnu] PDF objednávky ${orderId} se nepodařilo vytvořit: ${
        error instanceof Error ? error.message : String(error)
      } — e-mail odejde bez přílohy.`
    )
    return []
  }
}

const ORDER_FIELDS = [
  "id",
  "display_id",
  "email",
  "currency_code",
  "total",
  "items.*",
  "customer.first_name",
  "customer.last_name",
  "shipping_address.first_name",
  "shipping_address.last_name",
  "payment_collections.*",
  "payment_collections.payments.*",
  "metadata",
]

/**
 * #1 „Nová zaplacená objednávka" and #3 „Nové zadání zakázky".
 *
 * Both hang off `order.placed`, and a made-to-order order produces both: the
 * order still has to be packed and shipped, and the commission still has to be
 * read and confirmed.
 */
const onOrderPlaced = async ({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  /* Doprava do zahraničí: název vybrané služby ČP dřív, než ho e-mail ukáže. */
  await ensureInternationalOrderMethodName(container, data.id)

  // `items.*` is required for `total` to be computed at all — a projection
  // without it silently yields zero.
  const { data: orders } = await query.graph({
    entity: "order",
    fields: [...new Set([...ORDER_FIELDS, ...ORDER_SUMMARY_FIELDS])],
    filters: { id: data.id },
  })
  const order = orders[0]
  if (!order) {
    return
  }

  // The computed payment status lives in Medusa's own aggregation, not on the
  // order row. Unpaid orders are announced by the payment-problem notification
  // (#2, P6), not as a new sale.
  const paymentStatus = getLastPaymentStatus({
    currency_code: order.currency_code,
    payment_collections: order.payment_collections || [],
  } as any)

  /*
   * List pro dílnu (PDF, 17. 11. 2026) — přílohou k PRVNÍMU e-mailu, který
   * o objednávce odchází: „Nová objednávka", nebo u zakázky s problémem
   * platby „Nová zakázka". Když se list nepovede (generování, úložiště,
   * nedostupná adresa), e-mail odejde bez něj a chyba jde do logu.
   */
  const sheetAttachments =
    !isPaymentProblem(paymentStatus) || isMadeToOrder(order)
      ? await workshopSheetAttachments(container, order.id)
      : []
  let sheetAttached = false

  // Balné a doběrečné jsou servisní řádky, ne zboží — do počtu nepatří.
  const itemCount = ((order.items || []) as any[]).filter((item) => !isServiceLine(item)).length

  // Platba při převzetí (osobní odběr u pultu, dobírka) je jen autorizovaná —
  // „zaplacená" by majitelce lhala (#37, 9. 10. 2026).
  const paysLater = ((order.payment_collections || []) as any[])
    .flatMap((collection) => collection?.payments ?? [])
    .some((payment) => isPayLaterPaymentProvider(String(payment?.provider_id ?? "")))

  /*
   * Objednávka, kterou majitelka sama založila z poptávky (17. 11. 2026,
   * lib/commission-inquiry-order-create) — zadání zná, takže jí stačí jeden
   * e-mail s listem pro dílnu, ne „přečtěte si zadání".
   */
  const fromInquiry = (order as any)?.metadata?.created_from === "commission-inquiry"

  if (!isPaymentProblem(paymentStatus)) {
    const commission = isMadeToOrder(order) ? madeToOrderMoney(order) : null
    const zaplaceno = commission?.pureCommission ? "zaplacená záloha" : "zaplaceno"
    // Zakázka za 0 Kč (cena po domluvě) je v Meduse „zaplacená" — nulová
    // kolekce se počítá jako zaplacená. „Zaplacená celá" by ale lhalo.
    const priceLater = Boolean(commission) && Number(commission?.total ?? 0) <= 0.5
    const title = fromInquiry
      ? `Objednávka #${order.display_id} z poptávky — založená`
      : priceLater
        ? `Nová zakázka #${order.display_id} — cena po domluvě`
        : commission
      ? commission.outstanding > 0.5
        ? `Nová zakázka #${order.display_id} — ${zaplaceno} ${formatMoney(commission.paid, order.currency_code)}`
        : `Nová zakázka #${order.display_id} — zaplacená celá`
      : paysLater
        ? `Nová objednávka #${order.display_id} — platba při převzetí`
        : `Nová zaplacená objednávka #${order.display_id}`
    const description = commission
      ? [
          customerName(order),
          "zakázka",
          `celkem ${formatMoney(commission.total, order.currency_code)}`,
          `${zaplaceno} ${formatMoney(commission.paid, order.currency_code)}`,
          ...(commission.outstanding > 0.5
            ? [`zbývá doplatit ${formatMoney(commission.outstanding, order.currency_code)}`]
            : []),
          pocetPolozek(itemCount),
        ].join(" · ")
      : `${customerName(order)} · ${formatMoney(order.total, order.currency_code)} · ${pocetPolozek(itemCount)}`

    await notifyMerchant(container, {
      key: `mn:new-order:${order.id}`,
      title,
      description,
      audience: "owner",
      // D7: she works from her inbox, so this one is a bell entry *and* an
      // e-mail even though it is not urgent.
      email: true,
      resource: { id: order.id, type: "order" },
      attachments: sheetAttachments,
      /* Celá objednávka v e-mailu (19. 11. 2026, vývojář). */
      order: buildMerchantOrderSummary(
        order,
        process.env.BACKEND_PUBLIC_URL || process.env.MEDUSA_BACKEND_URL || null
      ),
    })
    sheetAttached = sheetAttachments.length > 0
  }

  if (isMadeToOrder(order) && !fromInquiry) {
    await notifyMerchant(container, {
      key: `mn:mto-new:${order.id}`,
      title: `Nová zakázka #${order.display_id} — přečtěte si zadání`,
      description: `${customerName(order)} si objednal(a) výrobu na míru. Zadání najdete v Zakázkách.`,
      audience: "owner",
      // D7 again: a commission is a "must read soon" item and she works from
      // her inbox, so it goes to e-mail exactly like a new paid order does.
      email: true,
      resource: { id: order.id, type: "order" },
      ...(sheetAttached ? {} : { attachments: sheetAttachments }),
    })
  }
}

/**
 * #9 „Objednávka připravena k odeslání" — the queue reached K odeslání, whether
 * she moved it there or a fulfilment created on the native page did.
 */
const onStageChanged = async ({
  event: { data },
  container,
}: SubscriberArgs<{ order_id: string; stage: string }>) => {
  if (data?.stage !== "shipping" || !data.order_id) {
    return
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: orders } = await query.graph({
    entity: "order",
    fields: ["id", "display_id"],
    filters: { id: data.order_id },
  })
  const order = orders[0]
  if (!order) {
    return
  }

  await notifyMerchant(container, {
    key: `mn:ready:${order.id}`,
    title: `Objednávka #${order.display_id} je připravená k odeslání`,
    description: "Najdete ji v Denní práci → K odeslání.",
    audience: "owner",
    resource: { id: order.id, type: "order" },
  })
}

/**
 * #7 „Doplatek přijat" — D4 makes this the moment she has been waiting for, so
 * it goes to her inbox as well as the bell.
 */
const onBalancePaid = async ({
  event: { data },
  container,
}: SubscriberArgs<{
  order_id: string
  payment_request_id: string
  amount?: number
  currency_code?: string
}>) => {
  if (!data?.payment_request_id) {
    return
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: orders } = data.order_id
    ? await query.graph({
        entity: "order",
        fields: ["id", "display_id"],
        filters: { id: data.order_id },
      })
    : { data: [] as any[] }
  const order = orders[0]

  await notifyMerchant(container, {
    key: `mn:balpaid:${data.payment_request_id}`,
    title: order
      ? `Doplatek u zakázky #${order.display_id} přijat`
      : "Doplatek přijat",
    description: `${formatMoney(
      data.amount,
      data.currency_code
    )} dorazilo. Zakázku můžete odeslat.`,
    audience: "owner",
    email: true,
    ...(order ? { resource: { id: order.id, type: "order" } } : {}),
  })
}

/** #14 „Recenze ke schválení" — D5 keeps every review manually moderated. */
const onReviewCreated = async ({
  event: { data },
  container,
}: SubscriberArgs<{
  id: string
  rating?: number
  product_title?: string | null
}>) => {
  if (!data?.id) {
    return
  }

  const rating = Number(data.rating)
  const stars = Number.isFinite(rating) ? `★${rating}` : ""
  const product = data.product_title ? ` — ${data.product_title}` : ""

  await notifyMerchant(container, {
    key: `mn:review:${data.id}`,
    title: `Nová recenze ke schválení ${stars}${product}`.trim(),
    description: "Schvalte nebo zamítněte ji v sekci Recenze.",
    audience: "owner",
    resource: { id: data.id, type: "review" },
  })
}

/**
 * One file, one exported handler per Medusa's subscriber contract — so the
 * handlers are dispatched by event name here.
 */
const handlers: Record<string, (args: SubscriberArgs<any>) => Promise<void>> = {
  "order.placed": onOrderPlaced,
  "merchant-order.stage-changed": onStageChanged,
  "made-to-order.balance-paid": onBalancePaid,
  "review.created": onReviewCreated,
}

export default async function merchantNotifications(args: SubscriberArgs<any>) {
  const handler = handlers[args.event.name]
  if (handler) {
    await handler(args)
  }
}

export const config: SubscriberConfig = {
  event: [
    "order.placed",
    "merchant-order.stage-changed",
    "made-to-order.balance-paid",
    "review.created",
  ],
}
