import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { getOrderDetailWorkflow } from "@medusajs/medusa/core-flows"
import { IDOKLAD_MODULE } from "../modules/idoklad"
import type IdokladModuleService from "../modules/idoklad/service"
import {
  IDOKLAD_BALANCE_METADATA_KEYS,
  IDOKLAD_METADATA_KEYS,
  type IdokladBankAccount,
  type IdokladExchangeRate,
  type IdokladInvoiceState,
} from "../modules/idoklad/types"
import {
  buildContactPayload,
  buildInvoicePayload,
  pickBankAccount,
  pickPaymentOptionId,
  invoiceFlavourFor,
  pragueDate,
  singleInvoiceLine,
  vatRateTypeFor,
} from "../modules/idoklad/utils"
import {
  commissionPaymentsText,
  splitCommissionPayments,
  type CommissionPaymentsText,
} from "./commission-breakdown"
import {
  buildCreditNoteItems,
  type CreditNoteStrategy,
} from "../modules/idoklad/credit-note"
import type { RefundLine } from "./claims/refund-rules"
import { MADE_TO_ORDER_MODULE } from "../modules/made-to-order"
import type MadeToOrderModuleService from "../modules/made-to-order/service"
import {
  customerName,
  formatMoney,
  orderLink,
  orderNumber,
  sendCustomerEmail,
} from "./customer-email"
import { emailLocaleOf } from "./email-locale"
import { notifyMerchant } from "./notify"
import { jeZkusebniRezim } from "./test-mode"
import { ensureInternationalOrderMethodName } from "./international-shipping"
import { isDepositRequest } from "./made-to-order/payment-kind"
import { voucherNoteForOrder } from "./gift-voucher-orders"
import { epsilonFor, toAmount } from "./ship-gate"
import { outstandingFor } from "./balance-payment"

/**
 * Invoicing an order in iDoklad (FINISHINGTODOLIST §1).
 *
 * ## The rules, in one place
 *
 * - An invoice is issued **once the order is fully paid** — a made-to-order
 *   deposit capture is not an invoice moment, the balance capture is.
 * - A **dobírka** order gets its invoice at handover to the carrier (unpaid),
 *   and is recorded as paid in iDoklad when the carrier's money is captured.
 * - Idempotency lives in `order.metadata.idoklad_*`: an existing
 *   `idoklad_invoice_id` means never issue again, `idoklad_invoice_paid_at`
 *   means never pay again. First writer wins; concurrent callers in this
 *   process additionally serialize through a per-order lock.
 * - When iDoklad is not configured (module not registered), every entry point
 *   logs and returns `skipped` — checkout and fulfilment never depend on it.
 *
 * The PDF is mirrored to our own file storage (MinIO) so the customer link
 * keeps working without iDoklad credentials, and the customer gets the
 * `invoice-issued` e-mail. Both of those are best-effort: a missing PDF or a
 * failed e-mail never rolls back an issued invoice.
 */

/** Composite provider id, mirrored in `storefront/src/lib/constants.tsx`. */
export const DOBIRKA_PROVIDER_ID = "pp_dobirka_ceska-posta"

export type IdokladActionResult = {
  status: "created" | "paid" | "exists" | "skipped" | "failed"
  /** Czech, safe to show in the admin. */
  reason?: string
  state?: IdokladInvoiceState
}

const ORDER_FIELDS = [
  "id",
  "display_id",
  "email",
  "currency_code",
  "total",
  "shipping_total",
  "metadata",
  "items.*",
  "shipping_methods.*",
  "billing_address.*",
  "shipping_address.*",
  "customer.first_name",
  "customer.last_name",
  "payment_collections.*",
  "payment_collections.payments.*",
]

/**
 * Loads the order THROUGH the detail workflow, not `query.graph`.
 *
 * The item and order totals are computed inside
 * `getOrderDetailWorkflow` — a plain graph read hands back rows without
 * them, which is how the first live invoice went out with zero-priced
 * lines and one huge „Zaokrouhlení". The workflow is the same source the
 * native order page and merchant-orders route read from, so the invoice
 * can never disagree with the screen she checked.
 */
export const loadInvoiceOrder = async (
  container: MedusaContainer,
  orderId: string
): Promise<any | null> => {
  try {
    const { result } = await getOrderDetailWorkflow(container).run({
      input: { order_id: orderId, fields: ORDER_FIELDS },
    })
    return (result as any) ?? null
  } catch {
    return null
  }
}

export const invoiceStateOf = (
  order: any,
  /* Zakázka má druhou fakturu na doplatek pod vlastními klíči — viz balanceInvoiceStateOf. */
  keys: typeof IDOKLAD_METADATA_KEYS | typeof IDOKLAD_BALANCE_METADATA_KEYS = IDOKLAD_METADATA_KEYS
): IdokladInvoiceState => {
  const metadata = (order?.metadata ?? {}) as Record<string, unknown>
  const numeric = Number(metadata[keys.invoiceId])
  const text = (key: string): string | null => {
    const value = metadata[key]
    return typeof value === "string" && value.trim().length ? value : null
  }
  return {
    invoice_id: Number.isFinite(numeric) && numeric > 0 ? numeric : null,
    invoice_number: text(keys.invoiceNumber),
    pdf_url: text(keys.pdfUrl),
    issued_at: text(keys.issuedAt),
    paid_at: text(keys.paidAt),
    error: text(keys.error),
  }
}

/** Faktura na doplatek zakázky (`idoklad_balance_invoice_*`), nebo null, dokud není. */
export const balanceInvoiceStateOf = (order: any): IdokladInvoiceState | null => {
  const state = invoiceStateOf(order, IDOKLAD_BALANCE_METADATA_KEYS)
  return state.invoice_id || state.invoice_number || state.error ? state : null
}

export const isDobirkaOrder = (order: any): boolean =>
  (order?.payment_collections ?? []).some((collection: any) =>
    (collection?.payments ?? []).some(
      (payment: any) => payment?.provider_id === DOBIRKA_PROVIDER_ID
    )
  )

/** Fully paid in the ship-gate sense: captured covers the total, to a haléř. */
export const isFullyCaptured = (order: any): boolean => {
  const captured = (order?.payment_collections ?? []).reduce(
    (sum: number, collection: any) => sum + toAmount(collection?.captured_amount),
    0
  )
  return captured >= toAmount(order?.total) - epsilonFor(order?.currency_code)
}

export const resolveIdokladService = (
  container: MedusaContainer
): IdokladModuleService | null => {
  try {
    return container.resolve<IdokladModuleService>(IDOKLAD_MODULE)
  } catch {
    return null
  }
}

/**
 * Event delivery is at-least-once and `shipment.created` can race
 * `payment.captured`, so in-process callers serialize per order. Cross-process
 * duplicates are caught by the metadata check re-done inside the lock.
 */

/**
 * Co doklad potřebuje navíc, když se neplatí v korunách (5. 11. 2026).
 *
 * Obchod prodává v korunách a eurech (lib/currencies). Eurová faktura musí
 * nést tři věci, které u korunové nejsou:
 *
 * 1. **Číslo měny** v číselníku iDokladu (EUR = 2).
 * 2. **Eurový účet agendy.** majitelka má v iDokladu korunový i eurový; bez toho
 *    by na faktuře stál korunový a zákazník by poslal eura tam, kde je banka
 *    převede svým kurzem.
 * 3. **Kurz.** Bez něj iDoklad počítá korunovou hodnotu dokladu jedna ku
 *    jedné — faktura na 60 € by se v účetnictví objevila jako 60 Kč. Bere se
 *    z lístku iDokladu, ne z našeho ČNB (`lib/cnb-rates`): čísla jsou stejná,
 *    ale na dokladu má stát přesně ten kurz, který vidí účetní.
 *
 * Když cokoli z toho selže, doklad se vystaví bez toho — chybějící faktura je
 * horší než faktura, u které se dopisuje kurz ručně.
 */
type MenaDokladu = {
  currencyId?: number
  bankAccount?: IdokladBankAccount | null
  exchangeRate?: IdokladExchangeRate | null
}

const menaDokladu = async (
  idoklad: IdokladModuleService,
  currencyCode: unknown
): Promise<MenaDokladu> => {
  const kod = String(currencyCode ?? "czk").toUpperCase()
  if (kod === "CZK") return {}

  const currencyId = await idoklad
    .findCurrencyIdByCode(kod)
    .catch(() => undefined)
  if (!currencyId) return {}

  const [ucty, kurz] = await Promise.all([
    idoklad.listBankAccounts().catch(() => [] as IdokladBankAccount[]),
    idoklad.findExchangeRate(currencyId).catch(() => undefined),
  ])

  return {
    currencyId,
    bankAccount: pickBankAccount(ucty, currencyId) ?? null,
    exchangeRate: kurz ?? null,
  }
}

const orderLocks = new Map<string, Promise<unknown>>()

const withOrderLock = async <T>(
  orderId: string,
  fn: () => Promise<T>
): Promise<T> => {
  const previous = orderLocks.get(orderId) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const stored = run.then(
    () => undefined,
    () => undefined
  )
  orderLocks.set(orderId, stored)
  try {
    return await run
  } finally {
    if (orderLocks.get(orderId) === stored) {
      orderLocks.delete(orderId)
    }
  }
}

const patchOrderMetadata = async (
  container: MedusaContainer,
  order: any,
  patch: Record<string, unknown>
): Promise<void> => {
  const orderModule = container.resolve(Modules.ORDER)
  await orderModule.updateOrders([
    {
      id: order.id,
      metadata: { ...((order.metadata ?? {}) as Record<string, unknown>), ...patch },
    },
  ] as never)
}

const describeError = (error: unknown): string => {
  if (error instanceof Error && error.message) {
    return error.message
  }
  return String(error ?? "Neznámá chyba")
}

const reportFailure = async (
  container: MedusaContainer,
  order: any,
  action: "issue" | "pay",
  message: string
): Promise<void> => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  logger.error(
    `[idoklad] Objednávka #${order?.display_id ?? order?.id}: ${message}`
  )

  await patchOrderMetadata(container, order, {
    [IDOKLAD_METADATA_KEYS.error]: message,
  }).catch(() => undefined)

  // D7: a technical failure belongs to the developer's inbox, once per order
  // and action — a retry that fails again reuses the key and stays quiet.
  await notifyMerchant(container, {
    key: `idoklad-${action}:${order?.id}`,
    title:
      action === "issue"
        ? `iDoklad: fakturu k objednávce #${order?.display_id ?? "?"} se nepodařilo vystavit`
        : `iDoklad: úhradu faktury k objednávce #${order?.display_id ?? "?"} se nepodařilo zapsat`,
    description: message,
    audience: "dev",
    email: true,
    ...(order?.id ? { resource: { id: order.id, type: "order" } } : {}),
  }).catch(() => undefined)
}

/**
 * Mirrors the invoice PDF into our own storage and returns its URL, or `null`
 * when anything along the way fails — the invoice itself already exists and
 * must not be rolled back because of a PDF.
 */
const storeInvoicePdf = async (
  container: MedusaContainer,
  idoklad: IdokladModuleService,
  invoiceId: number,
  invoiceNumber: string,
  /** Jazyk tiskové sestavy — u evropské faktury jazyk zákazníka. */
  language?: number
): Promise<string | null> => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    const pdf = await idoklad.getInvoicePdf(invoiceId, language)
    const fileModule = container.resolve(Modules.FILE)
    const [uploaded] = await fileModule.createFiles([
      {
        filename: `faktura-${invoiceNumber || invoiceId}.pdf`,
        mimeType: "application/pdf",
        // The provider decodes `content` as base64 — the same contract Medusa's
        // own /admin/uploads route uses (and made-to-order media follows).
        content: pdf.toString("base64"),
        access: "private" as const,
      },
    ])
    return uploaded?.url ?? null
  } catch (error) {
    logger.warn(
      `[idoklad] PDF faktury ${invoiceNumber || invoiceId} se nepodařilo uložit: ${describeError(error)}`
    )
    return null
  }
}

/**
 * Faktura jako příloha e-mailu (16. 11. 2026). Resend si PDF stáhne z naší
 * kopie (https) — jen https a jméno `faktura-<číslo>.pdf` projdou kontrolou
 * `attachmentsFromData`. Bez PDF `undefined` a e-mail ukáže tlačítko jako dřív.
 */
const invoiceAttachment = (
  number: string | null | undefined,
  pdfUrl: string | null | undefined
): Array<{ filename: string; url: string }> | undefined => {
  if (!pdfUrl || !pdfUrl.toLowerCase().startsWith("https://")) return undefined
  const safe = String(number ?? "").replace(/[^0-9A-Za-z-]/g, "") || "doklad"
  return [{ filename: `faktura-${safe}.pdf`, url: pdfUrl }]
}

const sendInvoiceEmail = async (
  container: MedusaContainer,
  order: any,
  state: IdokladInvoiceState
): Promise<void> => {
  // Jazyk objednávky (lib/email-locale) — částku formátuje tenhle kód sám.
  const locale = emailLocaleOf(order)
  await sendCustomerEmail(container, {
    template: "invoice-issued",
    to: order.email,
    key: `invoice:${state.invoice_id}`,
    orderId: order.id,
    locale,
    // PDF faktury jako příloha, ne odkaz (16. 11. 2026, vývojář).
    attachments: invoiceAttachment(state.invoice_number, state.pdf_url),
    data: {
      invoiceAttached: Boolean(invoiceAttachment(state.invoice_number, state.pdf_url)),
      customerName: customerName(order),
      orderNumber: orderNumber(order),
      orderLink: orderLink(order),
      invoiceNumber: state.invoice_number ?? "",
      invoicePdfUrl: state.pdf_url ?? "",
      totalAmount: formatMoney(order.total, order.currency_code, locale),
      // Celý rozpis objednávky do faktury — stejný obsah jako potvrzení.
      order,
      invoiceKind: "full",
    },
  }).catch((error) => {
    const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
    logger.warn(
      `[idoklad] E-mail s fakturou ${state.invoice_number} se nepodařilo odeslat: ${describeError(error)}`
    )
  })
}

export type EnsureInvoiceOptions = {
  /** Where the request came from — only used for honest logging. */
  source: "payment" | "handover" | "admin"
  /**
   * When true, a not-fully-captured order is skipped. The payment subscriber
   * sets this so a made-to-order *deposit* capture never produces an invoice;
   * handover (dobírka) and the admin button do not gate on money.
   */
  requireFullyCaptured?: boolean
}

/**
 * Issues the iDoklad invoice for an order, exactly once.
 */
export const ensureInvoiceForOrder = async (
  container: MedusaContainer,
  orderId: string,
  options: EnsureInvoiceOptions
): Promise<IdokladActionResult> => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  /*
   * Zkušební režim — před vším ostatním.
   *
   * Číselná řada faktur je jednosměrná: vytržené číslo se nevrací a deset
   * zkušebních objednávek udělá deset děr, které pak někdo vysvětluje. Proto
   * se to zavírá dřív, než se sáhne na iDoklad, ne až uvnitř.
   *
   * Vrací se `skipped`, ne chyba: volající (odběratel na `payment.captured`,
   * tlačítko v administraci) mají faktury jako vedlejší efekt a nesmí je
   * shodit to, že se zrovna zkouší.
   */
  /* Doprava do zahraničí: na faktuře „Poštovné — Česká pošta – <služba>". */
  await ensureInternationalOrderMethodName(container, orderId)

  if (await jeZkusebniRezim(container)) {
    logger.info(
      `[idoklad] Přeskakuji fakturu pro objednávku ${orderId} — je zapnutý zkušební režim.`
    )
    return {
      status: "skipped",
      reason: "Zkušební režim — faktura se nevystavuje.",
    }
  }

  const idoklad = resolveIdokladService(container)
  if (!idoklad) {
    logger.info(
      `[idoklad] Přeskakuji fakturu pro objednávku ${orderId} — IDOKLAD_CLIENT_ID/SECRET nejsou nastavené.`
    )
    return { status: "skipped", reason: "iDoklad není nakonfigurován." }
  }

  return withOrderLock(orderId, async () => {
    const order = await loadInvoiceOrder(container, orderId)
    if (!order) {
      return { status: "skipped", reason: "Objednávka nebyla nalezena." }
    }

    const state = invoiceStateOf(order)
    if (state.invoice_id) {
      return { status: "exists", state }
    }

    if (options.requireFullyCaptured && !isFullyCaptured(order)) {
      logger.info(
        `[idoklad] Objednávka #${order.display_id} zatím není plně uhrazena — faktura počká na doplatek.`
      )
      return { status: "skipped", reason: "Objednávka není plně uhrazena." }
    }

    try {
      // 1) The customer as a contact — reused by e-mail, created when new.
      const email = String(order.email ?? "").trim()
      let contact = email ? await idoklad.findContactByEmail(email) : null
      if (!contact) {
        const countryCode = (
          order.billing_address?.country_code ??
          order.shipping_address?.country_code ??
          "cz"
        ) as string
        const countryId = await idoklad
          .findCountryIdByCode(countryCode)
          .catch(() => undefined)
        contact = await idoklad.createContact(
          buildContactPayload(order, countryId)
        )
      }

      // 2) Agenda defaults + the payment option matching how the order pays.
      const defaults = await idoklad.getInvoiceDefault()
      const paymentOptions = await idoklad
        .listPaymentOptions()
        .catch(() => [])
      const paymentOptionId = pickPaymentOptionId(paymentOptions, {
        cod: isDobirkaOrder(order),
        defaultId: defaults.PaymentOptionId,
      })
      const mena = await menaDokladu(idoklad, order.currency_code)

      // 3) Create, then stamp metadata immediately — the invoice id is the
      //    idempotency fact and must survive even if PDF or e-mail fail.
      /* Poukaz se v objednávce chová jako sleva — na dokladu by po něm
         nezůstala stopa, tak ho jmenuje popis (částky se nemění). */
      const voucherNote = await voucherNoteForOrder(container, order.id)

      const invoice = await idoklad.createInvoice(
        buildInvoicePayload({
          order,
          defaults,
          partnerId: contact.Id,
          vatPayer: idoklad.vatPayer,
          paymentOptionId,
          numericSequenceId: idoklad.numericSequenceId,
          ...mena,
          description: [
            `Objednávka #${order.display_id ?? order.id}`,
            voucherNote,
          ]
            .filter(Boolean)
            .join(" · "),
        })
      )

      const issuedAt = new Date().toISOString()
      const stamped: Record<string, unknown> = {
        [IDOKLAD_METADATA_KEYS.invoiceId]: invoice.Id,
        [IDOKLAD_METADATA_KEYS.invoiceNumber]: invoice.DocumentNumber ?? "",
        [IDOKLAD_METADATA_KEYS.issuedAt]: issuedAt,
        [IDOKLAD_METADATA_KEYS.error]: null,
      }
      await patchOrderMetadata(container, order, stamped)
      order.metadata = {
        ...((order.metadata ?? {}) as Record<string, unknown>),
        ...stamped,
      }

      logger.info(
        `[idoklad] Faktura ${invoice.DocumentNumber} (${invoice.Id}) vystavena k objednávce #${order.display_id} [${options.source}].`
      )

      // 4) Best-effort tail: PDF to MinIO, e-mail to the customer.
      const pdfUrl = await storeInvoicePdf(
        container,
        idoklad,
        invoice.Id,
        invoice.DocumentNumber ?? String(invoice.Id),
        invoiceFlavourFor(order).reportLanguage
      )
      if (pdfUrl) {
        await patchOrderMetadata(container, order, {
          [IDOKLAD_METADATA_KEYS.pdfUrl]: pdfUrl,
        })
      }

      const nextState: IdokladInvoiceState = {
        invoice_id: invoice.Id,
        invoice_number: invoice.DocumentNumber ?? null,
        pdf_url: pdfUrl,
        issued_at: issuedAt,
        paid_at: null,
        error: null,
      }

      await sendInvoiceEmail(container, order, nextState)

      return { status: "created", state: nextState }
    } catch (error) {
      const message = describeError(error)
      await reportFailure(container, order, "issue", message)
      return { status: "failed", reason: message }
    }
  })
}

/**
 * Faktury u ZAKÁZKY — záloha a doplatek zvlášť.
 *
 * Zakázka se platí na dvakrát (záloha hned, doplatek po dokončení) a na obě
 * platby je faktura POVINNÁ. Proto tu nejede jedna faktura na celek jako u
 * běžné objednávky, ale dvě jednořádkové: „Záloha k zakázce" (na zaplacenou
 * zálohu) a „Doplatek zakázky" (na zaplacený doplatek). Každá se vystaví, jakmile
 * je ta platba zaplacená, hned se v iDokladu označí jako uhrazená a pošle se
 * zákazníkovi. Idempotentní přes metadata (záloha = idoklad_invoice_*, doplatek
 * = idoklad_balance_invoice_*). Neplátce DPH → jeden řádek bez DPH.
 */
export const ensureMadeToOrderInvoices = async (
  container: MedusaContainer,
  orderId: string
): Promise<IdokladActionResult> => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  if (await jeZkusebniRezim(container)) {
    return { status: "skipped", reason: "Zkušební režim — faktura se nevystavuje." }
  }
  const idoklad = resolveIdokladService(container)
  if (!idoklad) {
    return { status: "skipped", reason: "iDoklad není nakonfigurován." }
  }

  return withOrderLock(orderId, async () => {
    const order = await loadInvoiceOrder(container, orderId)
    if (!order) {
      return { status: "skipped", reason: "Objednávka nebyla nalezena." }
    }

    const mto = container.resolve<MadeToOrderModuleService>(MADE_TO_ORDER_MODULE)
    /*
     * Od 20. 10. 2026 (LEGAL_AUDIT § 0c) má objednávka zakázek víc (jedna na
     * položku). Faktury zůstávají DVĚ NA OBJEDNÁVKU (klíče v metadatech
     * objednávky jsou jedny): záloha = součet zaplacených záloh všech zakázek
     * (přijdou spolu z pokladny), doplatek = součet zaplacených doplatků —
     * vystaví se, až když žádná živá zakázka nic nedluží (dřív by faktura na
     * první doplatek „zamkla" klíč a druhý doplatek by zůstal bez dokladu).
     */
    const productionOrders = (await mto.listProductionOrders({
      order_id: orderId,
    } as never)) as any[]
    if (!productionOrders.length) {
      return { status: "skipped", reason: "Objednávka není zakázka." }
    }
    const requests = (await mto.listProductionPaymentRequests({
      production_order_id: productionOrders.map((productionOrder) => productionOrder.id),
    } as never)) as any[]

    const round2 = (value: number) => Math.round(value * 100) / 100
    /*
     * Záloha u ceny po domluvě má `type: "balance"` (jinak by se zaplacení
     * nezapsalo — viz made-to-order/payment-kind). Bez tohohle rozlišení
     * nepadla ani mezi zálohy, ani mezi doplatky, a zakázka zůstala bez
     * faktury (3. 11. 2026).
     */
    const paidDeposits = requests.filter(
      (r) => r.status === "paid" && isDepositRequest(r)
    )
    const paidBalances = requests.filter(
      (r) => r.status === "paid" && !isDepositRequest(r)
    )
    const sumAmounts = (rows: any[]) =>
      round2(rows.reduce((sum, row) => sum + toAmount(row.amount), 0))
    const paidDeposit = paidDeposits.length ? { amount: sumAmounts(paidDeposits) } : null
    const liveCommissions = productionOrders.filter(
      (productionOrder) => productionOrder.stage !== "cancelled"
    )
    const everyLiveSettled = liveCommissions.every(
      (productionOrder) =>
        outstandingFor(
          productionOrder,
          requests.filter((r) => r.production_order_id === productionOrder.id)
        ) <= 0.005
    )
    const paidBalance =
      paidBalances.length && everyLiveSettled ? { amount: sumAmounts(paidBalances) } : null
    const surchargeTotal = round2(
      productionOrders.reduce((sum, productionOrder) => sum + toAmount(productionOrder.surcharge), 0)
    )

    // Kontakt + výchozí agendu připravíme nejvýš jednou, a jen když opravdu
    // nějakou fakturu vystavujeme.
    let partnerId: number | null = null
    let defaults: any = null
    let paymentOptionId: number | undefined
    let mena: MenaDokladu = {}
    const prepareBits = async () => {
      if (partnerId !== null) return
      const email = String(order.email ?? "").trim()
      let contact = email ? await idoklad.findContactByEmail(email) : null
      if (!contact) {
        const countryCode = (order.billing_address?.country_code ??
          order.shipping_address?.country_code ??
          "cz") as string
        const countryId = await idoklad
          .findCountryIdByCode(countryCode)
          .catch(() => undefined)
        contact = await idoklad.createContact(
          buildContactPayload(order, countryId)
        )
      }
      partnerId = contact.Id
      defaults = await idoklad.getInvoiceDefault()
      const paymentOptions = await idoklad.listPaymentOptions().catch(() => [])
      paymentOptionId = pickPaymentOptionId(paymentOptions, {
        cod: false,
        defaultId: defaults.PaymentOptionId,
      })
      mena = await menaDokladu(idoklad, order.currency_code)
    }

    // Jazyk e-mailu s fakturou (metadata košíku → země doručení) — částky
    // v e-mailu formátuje tenhle kód, proto ho potřebuje dřív než provider.
    const emailLocale = emailLocaleOf(order)
    /* Zakázka zaplacená zčásti poukazem — na dokladu se to jmenuje stejně. */
    const voucherNote = await voucherNoteForOrder(container, order.id)

    const issuePhase = async (
      keys: {
        invoiceId: string
        invoiceNumber: string
        pdfUrl: string
        issuedAt: string
        paidAt: string
        error: string
      },
      amount: number,
      label: string,
      kind: "deposit" | "balance",
      balanceRemaining?: number,
      /** Příplatek, který je součástí TÉTO částky — na faktuře vlastní řádek. */
      surcharge?: number,
      /** Doplatek: rozpis plateb (záloha · doplatek · příplatek) do e-mailu. */
      commissionPayments?: CommissionPaymentsText | null
    ): Promise<boolean> => {
      const already = Number(
        (order.metadata as Record<string, unknown> | undefined)?.[keys.invoiceId]
      )
      if (Number.isFinite(already) && already > 0) return false
      const rounded = round2(amount)
      if (rounded <= 0) return false

      // Příplatek jako SAMOSTATNÁ položka doplatku (ne schovaný v jedné sumě):
      // základ „Doplatek" + řádek „Příplatek". Součet dá přesně zaplacenou
      // částku (ořízneme příplatek stropem částky, ať se nikdy nerozejdou).
      const surchargeLine = round2(Math.min(Math.max(0, surcharge ?? 0), rounded))
      const baseLine = round2(rounded - surchargeLine)
      const items =
        surchargeLine > 0.005
          ? [
              ...(baseLine > 0.005
                ? [singleInvoiceLine(label, baseLine, idoklad.vatPayer)]
                : []),
              singleInvoiceLine(
                `Příplatek — zakázka č. ${order.display_id ?? order.id}`,
                surchargeLine,
                idoklad.vatPayer
              ),
            ]
          : [singleInvoiceLine(label, rounded, idoklad.vatPayer)]

      try {
        await prepareBits()
        const invoice = await idoklad.createInvoice(
          buildInvoicePayload({
            order,
            defaults,
            partnerId: partnerId!,
            vatPayer: idoklad.vatPayer,
            paymentOptionId,
            numericSequenceId: idoklad.numericSequenceId,
            ...mena,
            items,
            description: [`${label} — obj. #${order.display_id ?? order.id}`, voucherNote]
              .filter(Boolean)
              .join(" · "),
          })
        )
        const issuedAt = new Date().toISOString()
        const stamp: Record<string, unknown> = {
          [keys.invoiceId]: invoice.Id,
          [keys.invoiceNumber]: invoice.DocumentNumber ?? "",
          [keys.issuedAt]: issuedAt,
          [keys.error]: null,
        }
        await patchOrderMetadata(container, order, stamp)
        order.metadata = {
          ...((order.metadata ?? {}) as Record<string, unknown>),
          ...stamp,
        }
        logger.info(
          `[idoklad] ${label} ${invoice.DocumentNumber} (${invoice.Id}) k zakázce #${order.display_id}.`
        )

        const pdfUrl = await storeInvoicePdf(
          container,
          idoklad,
          invoice.Id,
          invoice.DocumentNumber ?? String(invoice.Id),
          invoiceFlavourFor(order).reportLanguage
        )
        if (pdfUrl) {
          await patchOrderMetadata(container, order, { [keys.pdfUrl]: pdfUrl })
          ;(order.metadata as Record<string, unknown>)[keys.pdfUrl] = pdfUrl
        }

        // Ta platba je zaplacená → faktura rovnou jako uhrazená.
        try {
          await idoklad.fullyPayInvoice(invoice.Id, pragueDate())
          const paidStamp = new Date().toISOString()
          await patchOrderMetadata(container, order, {
            [keys.paidAt]: paidStamp,
          })
          ;(order.metadata as Record<string, unknown>)[keys.paidAt] = paidStamp
        } catch (error) {
          logger.warn(
            `[idoklad] Úhradu faktury ${invoice.DocumentNumber} se nepodařilo zapsat: ${describeError(
              error
            )}`
          )
        }

        await sendCustomerEmail(container, {
          template: "invoice-issued",
          to: order.email,
          key: `invoice:${invoice.Id}`,
          orderId: order.id,
          locale: emailLocale,
          // PDF faktury jako příloha, ne odkaz (16. 11. 2026, vývojář).
          attachments: invoiceAttachment(invoice.DocumentNumber, pdfUrl),
          data: {
            invoiceAttached: Boolean(invoiceAttachment(invoice.DocumentNumber, pdfUrl)),
            customerName: customerName(order),
            orderNumber: orderNumber(order),
            orderLink: orderLink(order),
            invoiceNumber: invoice.DocumentNumber ?? "",
            invoicePdfUrl: pdfUrl ?? "",
            totalAmount: formatMoney(rounded, order.currency_code, emailLocale),
            // Celý rozpis zakázky + (u zálohy) kolik ještě zbývá doplatit.
            order,
            invoiceKind: kind,
            balanceRemaining:
              kind === "deposit" &&
              typeof balanceRemaining === "number" &&
              balanceRemaining > 0
                ? formatMoney(balanceRemaining, order.currency_code, emailLocale)
                : undefined,
            commissionPayments: commissionPayments ?? null,
          },
        }).catch((error) =>
          logger.warn(
            `[idoklad] E-mail s fakturou ${invoice.DocumentNumber} se nepodařilo odeslat: ${describeError(
              error
            )}`
          )
        )
        return true
      } catch (error) {
        const message = describeError(error)
        await reportFailure(container, order, "issue", message)
        return false
      }
    }

    let created = false
    if (paidDeposit) {
      // Co po zaplacené záloze zbývá doplatit — z celku objednávky mínus záloha
      // (surcharge/doplatek upřesní její vlastní faktura později).
      const remaining = round2(
        toAmount(order.total) - toAmount(paidDeposit.amount)
      )
      created =
        (await issuePhase(
          IDOKLAD_METADATA_KEYS,
          toAmount(paidDeposit.amount),
          `Záloha k zakázce č. ${order.display_id ?? order.id}`,
          "deposit",
          remaining
        )) || created
    }
    if (paidBalance) {
      // Příplatek je celý v doplatku (záloha se počítá z původní ceny) → na
      // faktuře doplatku ho vyčleníme jako vlastní řádek (součet přes zakázky).
      const surcharge = surchargeTotal
      // Faktura zůstává jednoduchá (Doplatek + Příplatek) — majitelka nechce
      // měnit doklady (14. 10. 2026). Jen e-mail k ní dostane rozpis plateb.
      const meta = (order.metadata ?? {}) as Record<string, unknown>
      const depositInvoiceNumber =
        typeof meta[IDOKLAD_METADATA_KEYS.invoiceNumber] === "string"
          ? (meta[IDOKLAD_METADATA_KEYS.invoiceNumber] as string) || null
          : null
      created =
        (await issuePhase(
          IDOKLAD_BALANCE_METADATA_KEYS,
          toAmount(paidBalance.amount),
          `Doplatek zakázky č. ${order.display_id ?? order.id}`,
          "balance",
          undefined,
          surcharge,
          commissionPaymentsText(
            splitCommissionPayments({ requests, surcharge: surchargeTotal }),
            (amount) => formatMoney(amount, order.currency_code, emailLocale),
            depositInvoiceNumber
          )
        )) || created
    }
    return { status: created ? "created" : "exists" }
  })
}

/**
 * Records the order's invoice as fully paid in iDoklad, exactly once.
 * For dobírka this is the moment the carrier's money is recorded as captured.
 */
export const markInvoicePaidForOrder = async (
  container: MedusaContainer,
  orderId: string,
  paidAt?: string | Date | null
): Promise<IdokladActionResult> => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  /* Zkušební režim: není co označovat zaplaceným, faktura nevznikla. */
  if (await jeZkusebniRezim(container)) {
    return {
      status: "skipped",
      reason: "Zkušební režim — faktura se nevystavuje.",
    }
  }

  const idoklad = resolveIdokladService(container)
  if (!idoklad) {
    return { status: "skipped", reason: "iDoklad není nakonfigurován." }
  }

  return withOrderLock(orderId, async () => {
    const order = await loadInvoiceOrder(container, orderId)
    if (!order) {
      return { status: "skipped", reason: "Objednávka nebyla nalezena." }
    }

    const state = invoiceStateOf(order)
    if (!state.invoice_id) {
      return {
        status: "skipped",
        reason: "Objednávka zatím nemá vystavenou fakturu.",
        state,
      }
    }
    if (state.paid_at) {
      return { status: "exists", state }
    }

    try {
      await idoklad.fullyPayInvoice(state.invoice_id, pragueDate(paidAt))

      const paidStamp = new Date().toISOString()
      await patchOrderMetadata(container, order, {
        [IDOKLAD_METADATA_KEYS.paidAt]: paidStamp,
        [IDOKLAD_METADATA_KEYS.error]: null,
      })

      logger.info(
        `[idoklad] Faktura ${state.invoice_number ?? state.invoice_id} k objednávce #${order.display_id} označena jako uhrazená.`
      )

      return { status: "paid", state: { ...state, paid_at: paidStamp, error: null } }
    } catch (error) {
      const message = `Úhrada: ${describeError(error)}`
      await reportFailure(container, order, "pay", message)
      return { status: "failed", reason: message }
    }
  })
}

/**
 * Důvod opravného daňového dokladu — iDoklad ho vyžaduje (max. délku drží
 * konzervativně na 200 znacích). `reason` = druh žádosti („Odstoupení od
 * smlouvy", „Reklamace"…), jinak obecné vrácení peněz.
 */
export const creditNoteReasonFor = (
  reason: string | null | undefined,
  orderDisplayId: string
): string =>
  `${reason?.trim() || "Vrácení peněz"} — objednávka #${orderDisplayId}`.slice(0, 200)

/**
 * Opravný daňový doklad (dobropis) při vrácení peněz — modul reklamací, fáze 2.
 *
 * Jen PLNÉ vrácení = plný dobropis na celou fakturu; částečné se nechá na ruční
 * vystavení (přesné položky), majitelku na to upozorníme. Best-effort a
 * idempotentní (metadata `idoklad_credit_note_id`): chyba vrácení peněz
 * neshodí, jen se zapíše a pošle vývojáři. Zkušební režim i nenastavený iDoklad
 * se přeskakují stejně jako u faktur.
 */
export const issueCreditNoteForOrder = async (
  container: MedusaContainer,
  order: any,
  opts: { amount: number }
): Promise<{
  status: "issued" | "skipped" | "exists" | "error"
  number?: string
  pdf_url?: string
  reason?: string
}> => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  if (await jeZkusebniRezim(container)) {
    return { status: "skipped", reason: "Zkušební režim — dobropis se nevystavuje." }
  }
  const idoklad = resolveIdokladService(container)
  if (!idoklad) {
    return { status: "skipped", reason: "iDoklad není nakonfigurován." }
  }

  const metadata = (order.metadata ?? {}) as Record<string, any>
  if (metadata.idoklad_credit_note_id) {
    return {
      status: "exists",
      number: metadata.idoklad_credit_note_number ?? undefined,
      pdf_url: metadata.idoklad_credit_note_pdf_url ?? undefined,
    }
  }

  const state = invoiceStateOf(order)
  if (!state.invoice_id) {
    return {
      status: "skipped",
      reason: "K objednávce není faktura — dobropis nelze vystavit.",
    }
  }

  // Jen plné vrácení → plný dobropis. Částečné radši ručně, ať sedí položky.
  const full =
    opts.amount >= toAmount(order.total) - epsilonFor(order.currency_code)
  if (!full) {
    await notifyMerchant(container, {
      key: `idoklad-credit-partial:${order.id}`,
      title: `Dobropis k objednávce #${order.display_id} vystavte ručně`,
      description:
        "Vrácena jen část částky — opravný daňový doklad prosím vystavte v iDokladu podle skutečně vrácených položek.",
      audience: "owner",
      email: true,
      resource: { id: order.id, type: "order" },
    }).catch(() => undefined)
    return { status: "skipped", reason: "Částečné vrácení — dobropis ručně." }
  }

  return withOrderLock(order.id, async () => {
    try {
      const creditNote = (await idoklad.createCreditNoteForInvoice(
        state.invoice_id as number,
        // `CreditNoteReason` je u iDokladu povinný (viz issueCreditNoteForRefund).
        (draft) => ({
          ...draft,
          CreditNoteReason: creditNoteReasonFor(
            null,
            String(order.display_id ?? order.id)
          ),
        })
      )) as any
      const creditId = Number(creditNote?.Id)
      const creditNumber =
        typeof creditNote?.DocumentNumber === "string" && creditNote.DocumentNumber
          ? creditNote.DocumentNumber
          : String(creditId)

      let pdfUrl: string | null = null
      try {
        const pdf = await idoklad.getCreditNotePdf(creditId, invoiceFlavourFor(order).reportLanguage)
        const fileModule = container.resolve(Modules.FILE)
        const [uploaded] = await fileModule.createFiles([
          {
            filename: `dobropis-${creditNumber}.pdf`,
            mimeType: "application/pdf",
            content: pdf.toString("base64"),
            access: "private" as const,
          },
        ])
        pdfUrl = uploaded?.url ?? null
      } catch (pdfError) {
        logger.warn(
          `[idoklad] PDF dobropisu ${creditNumber} se nepodařilo uložit: ${describeError(pdfError)}`
        )
      }

      await patchOrderMetadata(container, order, {
        idoklad_credit_note_id: creditId,
        idoklad_credit_note_number: creditNumber,
        idoklad_credit_note_pdf_url: pdfUrl,
        idoklad_credit_note_issued_at: new Date().toISOString(),
      })

      logger.info(
        `[idoklad] Dobropis ${creditNumber} k objednávce #${order.display_id} vystaven.`
      )
      return { status: "issued", number: creditNumber, pdf_url: pdfUrl ?? undefined }
    } catch (error) {
      const message = describeError(error)
      logger.error(
        `[idoklad] Dobropis k objednávce #${order.display_id} se nepodařilo vystavit: ${message}`
      )
      await notifyMerchant(container, {
        key: `idoklad-credit:${order.id}`,
        title: `iDoklad: dobropis k objednávce #${order.display_id} se nepodařilo vystavit`,
        description: message,
        audience: "dev",
        email: true,
        resource: { id: order.id, type: "order" },
      }).catch(() => undefined)
      return { status: "error", reason: message }
    }
  })
}

/**
 * Dobropis za KAŽDOU refundaci (docs/reklamace-a-zruseni.md §13.3, §45 ZDPH).
 *
 * Z návrhu `GET /CreditNotes/Default/{invoiceId}` se ponechají jen položky
 * odpovídající košíku vrácení (`modules/idoklad/credit-note.ts`): plný
 * dobropis = návrh beze změny, částečný = zkrácené položky, a když se košík
 * na fakturu nedá spárovat, JEDEN řádek „Vrácení — …" na vrácenou částku vč.
 * DPH. Více dobropisů na objednávku žije v
 * `order.metadata.idoklad_credit_notes[]` (klíč `refund_id` = idempotence);
 * u plného vrácení se navíc zapíší stará pole `idoklad_credit_note_*`, ať
 * starší čtenáři (widget faktury) vidí plný dobropis jako dřív.
 *
 * Best-effort jako faktury: zkušební režim a nenastavený iDoklad = `skipped`
 * s důvodem (jde do hlášky i e-mailu), chyba iDokladu = `error` + upozornění
 * vývojáři; peníze se vrátily tak jako tak.
 */
export type CreditNoteRefundRef = {
  /** `refunds[].id` ze žádosti — klíč idempotence. */
  id: string
  amount: number
  lines?: RefundLine[] | null
  currency?: string | null
}

export type CreditNoteForRefundResult = {
  status: "issued" | "skipped" | "exists" | "error"
  number?: string
  pdf_url?: string
  reason?: string
  strategy?: CreditNoteStrategy
}

export type StoredCreditNote = {
  refund_id: string
  id: number
  number: string
  pdf_url: string | null
  amount: number
  issued_at: string
  strategy?: CreditNoteStrategy
}

export const CREDIT_NOTES_METADATA_KEY = "idoklad_credit_notes"

export const TEST_MODE_CREDIT_NOTE_REASON =
  "Zkušební režim — dobropis se vystaví až v ostrém režimu."

export const storedCreditNotesOf = (metadata: Record<string, unknown> | null | undefined): StoredCreditNote[] =>
  Array.isArray(metadata?.[CREDIT_NOTES_METADATA_KEY])
    ? (metadata![CREDIT_NOTES_METADATA_KEY] as unknown[]).filter(
        (entry): entry is StoredCreditNote =>
          Boolean(entry) && typeof entry === "object" && typeof (entry as any).refund_id === "string"
      )
    : []

export const issueCreditNoteForRefund = async (
  container: MedusaContainer,
  order: any,
  refund: CreditNoteRefundRef
): Promise<CreditNoteForRefundResult> => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  if (await jeZkusebniRezim(container)) {
    return { status: "skipped", reason: TEST_MODE_CREDIT_NOTE_REASON }
  }
  const idoklad = resolveIdokladService(container)
  if (!idoklad) {
    return { status: "skipped", reason: "iDoklad není nakonfigurován." }
  }

  const metadata = (order.metadata ?? {}) as Record<string, any>
  const already = storedCreditNotesOf(metadata).find((entry) => entry.refund_id === refund.id)
  if (already) {
    return {
      status: "exists",
      number: already.number,
      pdf_url: already.pdf_url ?? undefined,
      strategy: already.strategy,
    }
  }

  const state = invoiceStateOf(order)
  if (!state.invoice_id) {
    return {
      status: "skipped",
      reason: "K objednávce není faktura — dobropis nelze vystavit.",
    }
  }

  const amount = Math.round(Number(refund.amount) * 100) / 100
  if (!(amount > 0)) {
    return { status: "skipped", reason: "Nulová částka — není co dobropisovat." }
  }
  const full = amount >= toAmount(order.total) - epsilonFor(order.currency_code)
  // Plný dobropis vystavený starou cestou (před §13.3) — nevystavovat podruhé.
  if (full && metadata.idoklad_credit_note_id && !storedCreditNotesOf(metadata).length) {
    return {
      status: "exists",
      number: metadata.idoklad_credit_note_number ?? undefined,
      pdf_url: metadata.idoklad_credit_note_pdf_url ?? undefined,
    }
  }

  return withOrderLock(order.id, async () => {
    let strategy: CreditNoteStrategy = "single"
    try {
      const creditNote = (await idoklad.createCreditNoteForInvoice(
        state.invoice_id as number,
        (draft) => {
          const built = buildCreditNoteItems(draft, {
            amount,
            lines: refund.lines ?? null,
            orderDisplayId: String(order.display_id ?? order.id),
            vatRateTypeFallback: vatRateTypeFor(idoklad.vatPayer),
          })
          strategy = built.strategy
          // iDoklad vyžaduje důvod opravného dokladu (`CreditNoteReason`) —
          // bez něj API odmítne (změřeno 10. 10. 2026: „The CreditNoteReason
          // field is required"). Důvod = druh žádosti + číslo objednávky.
          return {
            ...draft,
            Items: built.items,
            CreditNoteReason: creditNoteReasonFor(
              (refund as { reason?: string | null }).reason ?? null,
              String(order.display_id ?? order.id)
            ),
          }
        }
      )) as any
      const creditId = Number(creditNote?.Id)
      const creditNumber =
        typeof creditNote?.DocumentNumber === "string" && creditNote.DocumentNumber
          ? creditNote.DocumentNumber
          : String(creditId)

      let pdfUrl: string | null = null
      try {
        const pdf = await idoklad.getCreditNotePdf(creditId, invoiceFlavourFor(order).reportLanguage)
        const fileModule = container.resolve(Modules.FILE)
        const [uploaded] = await fileModule.createFiles([
          {
            filename: `dobropis-${creditNumber}.pdf`,
            mimeType: "application/pdf",
            content: pdf.toString("base64"),
            access: "private" as const,
          },
        ])
        pdfUrl = uploaded?.url ?? null
      } catch (pdfError) {
        logger.warn(
          `[idoklad] PDF dobropisu ${creditNumber} se nepodařilo uložit: ${describeError(pdfError)}`
        )
      }

      // Metadata ČERSTVĚ — mezitím mohla přibýt stopa v `refund_history`
      // (refundační engine ji zapisuje před penězi) a přepsat ji nesmíme.
      const orderModule = container.resolve(Modules.ORDER)
      const [fresh] = await orderModule.listOrders({ id: order.id }, { select: ["id", "metadata"] } as never)
      const freshMetadata = ((fresh as any)?.metadata ?? metadata) as Record<string, unknown>
      const issuedAt = new Date().toISOString()
      const stored: StoredCreditNote = {
        refund_id: refund.id,
        id: creditId,
        number: creditNumber,
        pdf_url: pdfUrl,
        amount,
        issued_at: issuedAt,
        strategy,
      }
      await patchOrderMetadata(
        container,
        { id: order.id, metadata: freshMetadata },
        {
          [CREDIT_NOTES_METADATA_KEY]: [...storedCreditNotesOf(freshMetadata), stored],
          ...(full
            ? {
                idoklad_credit_note_id: creditId,
                idoklad_credit_note_number: creditNumber,
                idoklad_credit_note_pdf_url: pdfUrl,
                idoklad_credit_note_issued_at: issuedAt,
              }
            : {}),
        }
      )

      logger.info(
        `[idoklad] Dobropis ${creditNumber} (${strategy}) na ${amount} k objednávce #${order.display_id} vystaven.`
      )
      return { status: "issued", number: creditNumber, pdf_url: pdfUrl ?? undefined, strategy }
    } catch (error) {
      const message = describeError(error)
      logger.error(
        `[idoklad] Dobropis k objednávce #${order.display_id} (refundace ${refund.id}) se nepodařilo vystavit: ${message}`
      )
      await notifyMerchant(container, {
        key: `idoklad-credit:${order.id}:${refund.id}`,
        title: `iDoklad: dobropis k objednávce #${order.display_id} se nepodařilo vystavit`,
        description: `${message} Vrácená částka: ${amount}. Opravný doklad prosím vystavte ručně.`,
        audience: "dev",
        email: true,
        resource: { id: order.id, type: "order" },
      }).catch(() => undefined)
      return { status: "error", reason: message }
    }
  })
}
