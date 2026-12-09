import {
  beginOrderEditOrderWorkflow,
  cancelBeginOrderEditWorkflow,
  cancelOrderWorkflow,
  confirmOrderEditRequestWorkflow,
  createOrderPaymentCollectionWorkflow,
  createPaymentSessionsWorkflow,
  deleteOrderPaymentCollections,
  orderEditUpdateItemQuantityWorkflow,
  requestOrderEditRequestWorkflow,
} from "@medusajs/medusa/core-flows"
import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"
import type { IEventBusModuleService } from "@medusajs/framework/types"
import { MADE_TO_ORDER_MODULE } from "../../../../../../modules/made-to-order"
import MadeToOrderModuleService from "../../../../../../modules/made-to-order/service"
import { orderConfirmedPath } from "../../../../../../lib/storefront-url"
import {
  isOfflineSettlementMethod,
  OFFLINE_METHOD_LABELS,
  settleBalanceOffline,
} from "../../../../../../lib/balance-settlement"
import { formatMoney } from "../../../../../../lib/ship-gate"
import {
  ensureBalanceCollection,
  outstandingFor,
  findOpenBalanceCollection,
  stageAfterBalancePaid,
} from "../../../../../../lib/balance-payment"
import { assertNoMoneyLeft, loadOrderMoney } from "../../../../../../lib/claims/money"
import {
  commissionOfOrder,
  listCommissionsOfOrder,
} from "../../../../../../lib/made-to-order/orders-of"
import { startProduction } from "../../../../../../lib/made-to-order/start-production"
import {
  assertDepositPaidForAgreedPrice,
  sendAgreedPrice,
} from "../../../../../../lib/made-to-order/agreed-price"
import { applyShippingChoice } from "../../../../../../lib/made-to-order/shipping-choice"
import { isServiceLine } from "../../../../../../lib/packaging-lines"
import {
  LINE_QUANTITY_FIELDS,
  lineQuantityOf,
} from "../../../../../../lib/order-quantity"
import { cancelProductionStage } from "../../../../../../lib/production-cancel"
import type { MerchantOrderStage } from "../../../../../../modules/merchant-order/stages"
import { transitionMerchantOrderWorkflow } from "../../../../../../workflows/transition-merchant-order"
import { comgateLang } from "../../../../../../lib/email-locale"
import { emailLocaleForOrder } from "../../../../../../lib/customer-email"
import { toNumber } from "../../../../../../lib/amount"

type ProductionAction =
  | "confirm_specification"
  | "adjust_surcharge"
  | "notify_surcharge"
  | "set_internal_note"
  | "start_production"
  | "complete_production"
  | "request_balance"
  | "remind_balance"
  | "settle_balance_offline"
  | "announce_delay"
  | "send_agreed_price"
  | "cancel"

type ActionBody = {
  action: ProductionAction
  /**
   * Která zakázka objednávky (od 20. 10. 2026 jedna na položku, § 0c). Bez ní
   * projde jen objednávka s jedinou zakázkou — u víc zakázek 400.
   */
  production_order_id?: string | null
  agreed_total?: number
  /** send_agreed_price: procento zálohy (výchozí z profilu, nejvýš 50). */
  deposit_percentage?: number | null
  /**
   * send_agreed_price: domluvená záloha v Kč. Vyhrává nad procentem — u pultu
   * se domlouvá částka, ne podíl. Nejvýš polovina ceny výrobku (Z2).
   */
  deposit_amount?: number | null
  /**
   * Poštovné za VLASTNÍ zásilku této zakázky (0 = jede s jinou, nebo odběr).
   *
   * - `send_agreed_price`: poštovné domluvené spolu s cenou.
   * - `request_balance` (6. 11. 2026): poštovné za zásilku, která odejde
   *   zvlášť. Objednávka platí jedno poštovné v pokladně a nese ho první
   *   zakázka; každá další zásilka je jedno poštovné navíc a vybere se
   *   s doplatkem té zakázky, které patří.
   */
  shipping_total?: number | null
  /**
   * send_agreed_price: zvolená doprava objednávky. U ceny po domluvě si
   * zákazník objednal na osobní odběr; když se domluvíte na zásilce, musí se
   * vyměnit i doprava objednávky, jinak nejde vyrobit štítek ČP, nerozběhne
   * se sledování a e-maily mluví o vyzvednutí v provozovně
   * (lib/made-to-order/shipping-choice).
   */
  shipping_option_id?: string | null
  /** Balné k té vlastní zásilce (`send_agreed_price`, `request_balance`). */
  packaging_total?: number | null
  /** adjust_surcharge: příplatek v Kč (hlavní jednotka). Navyšuje doplatek. */
  surcharge?: number
  /** notify_surcharge: nepovinný důvod příplatku, uvidí ho zákazník v e-mailu. */
  reason?: string | null
  internal_note?: string | null
  estimated_completion_at?: string | null
  /** announce_delay: shown to the customer in the delay e-mail. */
  delay_reason?: string | null
  /**
   * request_balance: metoda ComGate (ALL/CARD…). settle_balance_offline:
   * `cash` | `card_on_site` | `bank_transfer` — jak zákazník zaplatil na místě.
   */
  method?: string
  /** settle_balance_offline: nepovinná částka; musí se rovnat dluhu (jen celý doplatek). */
  amount?: number | null
  /** settle_balance_offline: poznámka k platbě (jen pro majitelku, do metadat kolekce). */
  note?: string | null
}

const COMGATE_PROVIDER_ID = "pp_comgate_comgate"

const roundMoney = (value: number) => Math.round(value * 100) / 100

const requireStage = (stage: string, allowed: string[]) => {
  if (!allowed.includes(stage)) {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "Tato akce není v aktuálním stavu zakázky dostupná."
    )
  }
}

/**
 * Production milestones move the merchant queue through the same workflow the queue
 * itself uses, instead of writing `merchant_order_state` directly.
 *
 * The previous inline version bypassed the distributed lock, the transition guard and
 * the compensation handler, so a production action could leave the queue in a stage the
 * merchant UI considers unreachable. `reconcile: true` is set because these are
 * consequences of a production step, not merchant stage clicks.
 */
const setMerchantStage = async (
  req: MedusaRequest,
  orderId: string,
  stage: MerchantOrderStage
) => {
  const { result } = await transitionMerchantOrderWorkflow(req.scope).run({
    input: {
      order_id: orderId,
      stage,
      changed_by: (req as any).auth_context?.actor_id || null,
      reconcile: true,
    },
  })
  return result
}

const loadOrder = async (req: MedusaRequest) => {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: orders } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "display_id",
      "email",
      "customer_id",
      "currency_code",
      "total",
      "items.id",
      // Množství přes detail i řádek — výslovné `items.quantity` z query.graph
      // nechodí (lib/order-quantity); delta ceny se dělí množstvím řádku.
      ...LINE_QUANTITY_FIELDS,
      "items.unit_price",
      "items.metadata",
      "payment_collections.id",
      "payment_collections.amount",
      "payment_collections.status",
      "payment_collections.metadata",
      "payment_collections.payment_sessions.*",
    ],
    filters: { id: req.params.orderId },
  })
  if (!orders[0]) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Objednávka nebyla nalezena.")
  }
  return orders[0] as any
}

const adjustNativeOrderTotal = async (
  req: MedusaRequest,
  order: any,
  requestedTotal: number
) => {
  const currentTotal = toNumber(order.total)
  const delta = roundMoney(requestedTotal - currentTotal)
  if (Math.abs(delta) <= 0.005) return currentTotal

  const snapshotCollection = (order.payment_collections || []).find(
    (collection: any) => collection?.metadata?.made_to_order
  )
  const productionLineIds = new Set(
    Array.isArray(snapshotCollection?.metadata?.production_lines)
      ? snapshotCollection.metadata.production_lines.map(
          (line: any) => line.line_item_id
        )
      : []
  )
  const item = (order.items || []).find((candidate: any) =>
    productionLineIds.has(candidate.id)
  )

  if (!item) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "V objednávce chybí řádek zakázkové výroby pro úpravu ceny."
    )
  }

  const quantity = Math.max(1, lineQuantityOf(item))
  const unitPrice = toNumber(item.unit_price)
  const nextUnitPrice = roundMoney(unitPrice + delta / quantity)
  if (nextUnitPrice < 0) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      "Domluvená cena by vytvořila zápornou cenu produktu."
    )
  }

  let editStarted = false
  try {
    await beginOrderEditOrderWorkflow(req.scope).run({
      input: {
        order_id: order.id,
        created_by: (req as any).auth_context?.actor_id,
        description: "Upřesnění konečné ceny zakázkové výroby",
      },
    })
    editStarted = true
    await orderEditUpdateItemQuantityWorkflow(req.scope).run({
      input: {
        order_id: order.id,
        items: [
          {
            id: item.id,
            quantity,
            unit_price: nextUnitPrice,
            metadata: item.metadata || {},
          },
        ],
      },
    })
    await requestOrderEditRequestWorkflow(req.scope).run({
      input: {
        order_id: order.id,
        requested_by: (req as any).auth_context?.actor_id,
      },
    })
    await confirmOrderEditRequestWorkflow(req.scope).run({
      input: {
        order_id: order.id,
        confirmed_by: (req as any).auth_context?.actor_id,
      },
    })
  } catch (error) {
    if (editStarted) {
      await cancelBeginOrderEditWorkflow(req.scope)
        .run({ input: { order_id: order.id } })
        .catch(() => undefined)
    }
    throw error
  }

  const refreshed = await loadOrder(req)
  return toNumber(refreshed.total)
}

const paymentUrlFromSession = (session: any): string | null => {
  const data = session?.data || {}
  for (const key of ["redirectUrl", "redirect", "payment_url"]) {
    if (typeof data[key] === "string" && data[key].startsWith("https://")) {
      return data[key]
    }
  }
  return null
}

export const POST = async (
  req: MedusaRequest<ActionBody>,
  res: MedusaResponse
) => {
  const body = req.body || ({} as ActionBody)
  const actions: ProductionAction[] = [
    "confirm_specification",
    "adjust_surcharge",
    "notify_surcharge",
    "set_internal_note",
    "start_production",
    "complete_production",
    "request_balance",
    // P6-5. Deliberately a *manual* action with no scheduled counterpart: D4
    // says nothing chases a customer on its own, so the only reminder that ever
    // goes out is one she chose to send.
    "remind_balance",
    // „Zaplaceno na místě" — doplatek zakázky zaplacený u pultu / převodem,
    // mimo bránu. Zapíše peníze k objednávce A pošle fakturu s potvrzením.
    "settle_balance_offline",
    "announce_delay",
    // Cena po domluvě: domluvená cena + e-mail „zaplatit zálohu / celé".
    "send_agreed_price",
    "cancel",
  ]
  if (!actions.includes(body.action)) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "Neplatná akce zakázky.")
  }

  const madeToOrder = req.scope.resolve<MadeToOrderModuleService>(
    MADE_TO_ORDER_MODULE
  )
  const eventBus = req.scope.resolve<IEventBusModuleService>(Modules.EVENT_BUS)
  // Zakázka = položka (§ 0c): akce patří JEDNÉ zakázce objednávky.
  let productionOrder: any = await commissionOfOrder(
    req.scope,
    req.params.orderId,
    body.production_order_id ?? null
  )
  if (!productionOrder) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      "Zakázková výroba nebyla pro tuto objednávku nalezena."
    )
  }

  const now = new Date()
  if (body.action === "confirm_specification") {
    requireStage(productionOrder.stage, ["specification_pending"])

    // Cena se tu NEEDITUJE (majitelčino přání) — potvrdí se za domluvenou =
    // původní. Navýšení ceny řeší vlastní akce `adjust_surcharge` (příplatek).
    // Volitelně se uloží termín dokončení a interní poznámka.
    if (body.estimated_completion_at) {
      const deadline = new Date(body.estimated_completion_at)
      if (Number.isNaN(deadline.getTime())) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "Termín dokončení není platné datum."
        )
      }
      const startOfToday = new Date()
      startOfToday.setHours(0, 0, 0, 0)
      if (deadline.getTime() < startOfToday.getTime()) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          "Termín dokončení nemůže být v minulosti."
        )
      }
    }
    productionOrder = await madeToOrder.updateProductionOrders({
      id: productionOrder.id,
      stage: "confirmed",
      agreed_total: toNumber(
        productionOrder.agreed_total ?? productionOrder.original_total
      ),
      final_total_confirmed_at: now,
      specification_confirmed_at: now,
      estimated_completion_at: body.estimated_completion_at
        ? new Date(body.estimated_completion_at)
        : productionOrder.estimated_completion_at,
      ...(body.internal_note !== undefined
        ? { internal_note: body.internal_note?.trim() || null }
        : {}),
    })
    await setMerchantStage(req, req.params.orderId, "working")
    await eventBus.emit({
      name: "made-to-order.specification-confirmed",
      data: {
        order_id: req.params.orderId,
        production_order_id: productionOrder.id,
      },
    })
  }

  // Příplatek — vlastní částka navíc nad cenu. Jde nastavit v kterémkoli
  // aktivním stavu (víc práce se ukáže kdykoli), navýší doplatek (outstanding).
  if (body.action === "adjust_surcharge") {
    const surcharge = roundMoney(Number(body.surcharge))
    if (!Number.isFinite(surcharge) || surcharge < 0) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Příplatek musí být nula nebo kladná částka."
      )
    }
    productionOrder = await madeToOrder.updateProductionOrders({
      id: productionOrder.id,
      surcharge,
    })

    // Kolekce doplatku se hned srovná na nový dluh (dohodnuto + příplatek −
    // zaplaceno), ať nativní „Nesplacená částka" sedí a nevznikne druhá
    // kolekce při výzvě. Fail-open: příplatek je uložený i bez toho.
    try {
      const order = await loadOrder(req)
      const payments = await madeToOrder.listProductionPaymentRequests({
        production_order_id: productionOrder.id,
      } as any)
      const paid = payments
        .filter((payment: any) => payment.status === "paid")
        .reduce((sum: number, payment: any) => sum + toNumber(payment.amount), 0)
      const owed = roundMoney(
        Math.max(
          0,
          toNumber(productionOrder.agreed_total ?? productionOrder.original_total) +
            surcharge -
            paid
        )
      )
      if (owed > 0.005) {
        await ensureBalanceCollection(req.scope, order, owed, productionOrder.id)
      }
    } catch (error) {
      req.scope
        .resolve(ContainerRegistrationKeys.LOGGER)
        .warn(
          `[zakázka] Kolekci doplatku u ${req.params.orderId} se po příplatku nepodařilo srovnat: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
    }
  }

  // Informovat zákazníka o příplatku — RUČNÍ e-mail (ne automaticky po uložení).
  // Příplatek je navýšení nad cenu, na kterou zákazník kývnul u objednávky, tak
  // se o něm dozví dřív, než mu přijde výzva k doplacení. Platí se pak běžnou
  // výzvou k doplacení, ne odtud. Token dělá každé kliknutí reálný e-mail.
  if (body.action === "notify_surcharge") {
    requireStage(productionOrder.stage, [
      "specification_pending",
      "confirmed",
      "in_production",
      "awaiting_balance",
    ])
    const surcharge = toNumber(productionOrder.surcharge)
    if (surcharge <= 0.005) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "Zakázka nemá žádný příplatek, o kterém by šlo informovat."
      )
    }
    const order = await loadOrder(req)
    const payments = await madeToOrder.listProductionPaymentRequests({
      production_order_id: productionOrder.id,
    } as any)
    const paid = payments
      .filter((payment: any) => payment.status === "paid")
      .reduce((sum: number, payment: any) => sum + toNumber(payment.amount), 0)
    const total =
      toNumber(productionOrder.agreed_total ?? productionOrder.original_total) +
      surcharge
    const outstanding = roundMoney(Math.max(0, total - paid))
    await eventBus.emit({
      name: "made-to-order.surcharge-notified",
      data: {
        order_id: req.params.orderId,
        production_order_id: productionOrder.id,
        surcharge: roundMoney(surcharge),
        outstanding,
        reason: body.reason?.trim() || null,
        token: now.toISOString(),
      },
    })
  }

  // Interní poznámka — uloží se samostatně (v pravém baru u zákazníka).
  if (body.action === "set_internal_note") {
    productionOrder = await madeToOrder.updateProductionOrders({
      id: productionOrder.id,
      internal_note: body.internal_note?.trim() || null,
    })
  }

  if (body.action === "send_agreed_price") {
    /*
     * Doprava napřed: Potvrzení zakázky v příloze e-mailu i jeho text berou
     * způsob dopravy z objednávky, takže se musí vyměnit dřív, než e-mail
     * odejde. Když výměna selže, cena se neposílá — zákazník by dostal
     * poštovné za dopravu, která na objednávce není.
     */
    if (body.shipping_option_id) {
      await applyShippingChoice(req.scope, {
        orderId: req.params.orderId,
        shippingOptionId: String(body.shipping_option_id),
      })
    }
    const sent = await sendAgreedPrice(req.scope, {
      orderId: req.params.orderId,
      productionOrder,
      agreedTotal: Number(body.agreed_total),
      depositPercentage: body.deposit_percentage ?? null,
      depositAmount: body.deposit_amount ?? null,
      shippingTotal: body.shipping_total ?? null,
      packagingTotal: body.packaging_total ?? null,
    })
    productionOrder = sent.productionOrder
  }

  if (body.action === "start_production") {
    // Cena po domluvě: bez poslané ceny a zaplacené zálohy výroba nezačne.
    await assertDepositPaidForAgreedPrice(req.scope, productionOrder)
    // Z3 (LEGAL_AUDIT.md § 0): zahájení výroby platí od e-mailu „Zakázka je ve
    // výrobě" — posílá se SYNCHRONNĚ v lib/made-to-order/start-production;
    // když neodejde, fáze se vrátí a akce skončí chybou. Už oznámená zakázka
    // (opakované kliknutí) e-mail nedostane podruhé.
    if (!productionOrder.production_start_notified_at) {
      requireStage(productionOrder.stage, ["confirmed"])
    }
    const started = await startProduction(req.scope, {
      productionOrder,
      orderId: req.params.orderId,
    })
    productionOrder = started.production_order
    await setMerchantStage(req, req.params.orderId, "working")
    // Event zůstává pro majitelku / další odběratele; zákaznický e-mail už na
    // něm NEVISÍ (šel by podruhé a bez záruky doručení).
    if (started.email_sent) {
      await eventBus.emit({
        name: "made-to-order.production-started",
        data: {
          order_id: req.params.orderId,
          production_order_id: productionOrder.id,
          production_start_notified_at:
            productionOrder.production_start_notified_at ?? now.toISOString(),
        },
      })
    }
  }

  if (body.action === "complete_production") {
    requireStage(productionOrder.stage, ["in_production"])
    const payments = await madeToOrder.listProductionPaymentRequests({
      production_order_id: productionOrder.id,
    } as any)
    const paid = payments
      .filter((payment: any) => payment.status === "paid")
      .reduce((sum: number, payment: any) => sum + toNumber(payment.amount), 0)
    const total =
      toNumber(productionOrder.agreed_total ?? productionOrder.original_total) +
      toNumber(productionOrder.surcharge)
    const fullyPaid = paid >= total - 0.005
    productionOrder = await madeToOrder.updateProductionOrders({
      id: productionOrder.id,
      stage: fullyPaid ? "ready_to_ship" : "awaiting_balance",
      production_completed_at: now,
      ready_to_ship_at: fullyPaid ? now : null,
    })

    // Dokončení výroby → e-mail „zakázka je hotová" (zákaznický subscriber).
    // Doplatek zůstává RUČNÍ (tlačítko) — tady se jen oznámí dokončení; u
    // nezaplaceného zůstatku e-mail napoví, že výzva k doplacení přijde.
    await eventBus.emit({
      name: "made-to-order.production-completed",
      data: {
        order_id: req.params.orderId,
        production_order_id: productionOrder.id,
        fully_paid: fullyPaid,
        outstanding: roundMoney(Math.max(0, total - paid)),
      },
    })
  }

  if (body.action === "announce_delay") {
    // Any stage where a promised date can still slip. Terminal stages and the
    // pre-confirmation stage (no date was promised yet) are excluded.
    requireStage(productionOrder.stage, [
      "confirmed",
      "in_production",
      "awaiting_balance",
    ])

    if (!body.estimated_completion_at) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Nový termín dokončení je povinný."
      )
    }
    const newDeadline = new Date(body.estimated_completion_at)
    if (Number.isNaN(newDeadline.getTime())) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Nový termín dokončení není platné datum."
      )
    }
    const startOfToday = new Date()
    startOfToday.setHours(0, 0, 0, 0)
    if (newDeadline.getTime() < startOfToday.getTime()) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Nový termín dokončení nemůže být v minulosti."
      )
    }

    const originalDeadline = productionOrder.estimated_completion_at
      ? new Date(productionOrder.estimated_completion_at)
      : null

    productionOrder = await madeToOrder.updateProductionOrders({
      id: productionOrder.id,
      estimated_completion_at: newDeadline,
    })

    // The customer e-mail (§16 „Výroba se protáhne") hangs off this event.
    // Emitted rather than sent inline so a mail problem cannot fail the date
    // change she just saved — same reasoning as specification-confirmed.
    await eventBus.emit({
      name: "made-to-order.delay-announced",
      data: {
        order_id: req.params.orderId,
        production_order_id: productionOrder.id,
        original_completion_at: originalDeadline?.toISOString() ?? null,
        new_completion_at: newDeadline.toISOString(),
        reason: body.delay_reason?.trim() || null,
      },
    })
  }

  if (body.action === "request_balance") {
    // Výzvu k doplacení lze poslat kdykoli během živé zakázky (ne jen po
    // dokončení výroby) — majitelka chce umět vyžádat doplatek hned, jakmile je
    // jasné, co zbývá. Terminální stavy a plně zaplacenou zakázku to vynechá.
    requireStage(productionOrder.stage, [
      "specification_pending",
      "confirmed",
      "in_production",
      "awaiting_balance",
    ])
    const order = await loadOrder(req)

    /*
     * Poštovné za vlastní zásilku (6. 11. 2026).
     *
     * Objednávka zaplatí v pokladně jedno poštovné a nese ho první zakázka.
     * Když další zakázka odejde ZVLÁŠŤ, je to jedno poštovné navíc — zapíše
     * se jí sem a vybere se s jejím doplatkem. Víc než jedno poštovné na
     * zásilku tím vzniknout nemůže: číslo patří zakázce, ne košíku, a každá
     * zakázka má svůj doplatek.
     */
    const extra = (value: unknown, label: string): number | undefined => {
      if (value === null || value === undefined || value === "") return undefined
      const amount = roundMoney(Number(value))
      if (!Number.isFinite(amount) || amount < 0) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `${label} nemůže být záporné.`
        )
      }
      return amount
    }
    const noveShipping = extra(body.shipping_total, "Poštovné")
    const novePackaging = extra(body.packaging_total, "Balné")
    if (noveShipping !== undefined || novePackaging !== undefined) {
      productionOrder = await madeToOrder.updateProductionOrders({
        id: productionOrder.id,
        ...(noveShipping !== undefined ? { shipping_total: noveShipping } : {}),
        ...(novePackaging !== undefined ? { packaging_total: novePackaging } : {}),
      } as never)
    }

    const payments = await madeToOrder.listProductionPaymentRequests({
      production_order_id: productionOrder.id,
    } as any)
    /*
     * Dluh přes JEDINOU definici (`ship-gate.productionOutstanding`).
     *
     * Dřív se tu počítalo `(agreed ?? original) + surcharge − paid` vlastní
     * kopií, která vynechávala `shipping_total` a `packaging_total` — přesně
     * to, před čím ta funkce varuje. Odkaz k zaplacení pak zněl na nižší
     * částku, než jakou brána odeslání vyžaduje, takže zákazník „zaplatil
     * všechno" a zásilka se přesto nepustila. Pro zakázky bez poštovného a
     * balného (všechny do dneška) vrací obě cesty totéž.
     */
    const outstanding = outstandingFor(productionOrder, payments)

    if (outstanding <= 0.005) {
      // Zaplaceno — vyrobená zakázka jde do „připraveno", rozpracovaná zůstává.
      if (stageAfterBalancePaid(productionOrder.stage)) {
        productionOrder = await madeToOrder.updateProductionOrders({
          id: productionOrder.id,
          stage: "ready_to_ship",
          ready_to_ship_at: now,
        })
      }
    } else {
      // Znovu se použije jen odkaz na STEJNOU částku — jinak by příplatek
      // přidaný po první výzvě nechal zákazníka zaplatit starou, nižší sumu.
      const reusable = payments.find(
        (payment: any) =>
          payment.type === "balance" &&
          ["pending", "sent"].includes(payment.status) &&
          payment.payment_url &&
          Math.abs(toNumber(payment.amount) - outstanding) <= 0.01
      ) as any

      if (reusable) {
        await eventBus.emit({
          name: "made-to-order.balance-requested",
          data: {
            order_id: order.id,
            payment_request_id: reusable.id,
          },
        })
        await madeToOrder.updateProductionPaymentRequests({
          id: reusable.id,
          status: "sent",
          sent_at: now,
        })
      } else {
        // Jediná otevřená kolekce doplatku TÉTO zakázky, srovnaná na dluh (lib/balance-payment).
        const collection = await ensureBalanceCollection(req.scope, order, outstanding, productionOrder.id)

        const idempotencyKey = `balance:${productionOrder.id}:${outstanding}`
        const previous = payments.find(
          (payment: any) => payment.idempotency_key === idempotencyKey
        ) as any
        const request = previous
          ? await madeToOrder.updateProductionPaymentRequests({
              id: previous.id,
              status: "pending",
              create_state: "creating",
              payment_collection_id: collection.id,
              provider_error_reason: null,
            })
          : await madeToOrder.createProductionPaymentRequests({
              type: "balance",
              status: "pending",
              amount: outstanding,
              currency_code: String(order.currency_code || "czk").toLowerCase(),
              payment_collection_id: collection.id,
              idempotency_key: idempotencyKey,
              create_state: "creating",
              production_order_id: productionOrder.id,
            } as any)

        try {
          const { result: session } = await createPaymentSessionsWorkflow(
            req.scope
          ).run({
            input: {
              payment_collection_id: collection.id,
              provider_id: COMGATE_PROVIDER_ID,
              customer_id: order.customer_id || undefined,
              data: {
                method: body.method || "ALL",
                email: order.email,
                country_code: "CZ",
                label: `Obj. ${order.display_id || "doplatek"}`.slice(0, 16),
                name: `Doplatek objednávky ${order.display_id || order.id}`,
                // Brána v jazyce objednávky (lib/email-locale) — prohlížeč ji nepřeloží.

                lang: comgateLang(await emailLocaleForOrder(req.scope, order)),
                production_payment_request_id: request.id,
                // Návrat z ComGate po doplatku na reálnou stránku objednávky,
                // ne na neexistující /payment/{session}/confirmed (404).
                url_paid: orderConfirmedPath(order.id, "paid"),
                url_cancelled: orderConfirmedPath(order.id, "zruseno"),
                url_pending: orderConfirmedPath(order.id, "ceka"),
              },
            },
          })
          const paymentUrl = paymentUrlFromSession(session)
          if (!paymentUrl) {
            throw new Error("ComGate nevrátil platební odkaz.")
          }
          const providerData = (session as any).data || {}
          await madeToOrder.updateProductionPaymentRequests({
            id: request.id,
            status: "sent",
            create_state: "created",
            payment_session_id: (session as any).id,
            provider_transaction_id:
              providerData.transId || providerData.id || null,
            payment_url: paymentUrl,
            selected_method: providerData.method || body.method || "ALL",
            provider_status: providerData.providerStatus || "PENDING",
            sent_at: now,
            last_checked_at: now,
          })
          await eventBus.emit({
            name: "made-to-order.balance-requested",
            data: { order_id: order.id, payment_request_id: request.id },
          })
          productionOrder = await madeToOrder.updateProductionOrders({
            id: productionOrder.id,
            balance_requested_at: now,
          })
        } catch (error) {
          await madeToOrder.updateProductionPaymentRequests({
            id: request.id,
            status: "failed",
            create_state: "unknown",
            provider_error_reason:
              error instanceof Error ? error.message : "Neznámá chyba ComGate",
            last_checked_at: now,
          })
          await setMerchantStage(
            req,
            req.params.orderId,
            "payment_problem"
          )
          throw error
        }
      }
    }
  }

  if (body.action === "remind_balance") {
    requireStage(productionOrder.stage, [
      "specification_pending",
      "confirmed",
      "in_production",
      "awaiting_balance",
    ])
    const payments = await madeToOrder.listProductionPaymentRequests({
      production_order_id: productionOrder.id,
    } as any)

    const open = payments.find(
      (payment: any) =>
        payment.type === "balance" &&
        ["pending", "sent"].includes(payment.status)
    ) as any

    if (!open) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        "Není o co připomínat — u zakázky není otevřená žádost o doplatek."
      )
    }

    // A reminder re-sends the SAME payment link, but as a genuinely new e-mail:
    // the per-click `reminder_token` makes the subscriber's dedupe key unique,
    // so the customer is actually reminded. A redelivery of this same event
    // carries the same token and is still deduped.
    const eventBus2 = req.scope.resolve<IEventBusModuleService>(Modules.EVENT_BUS)
    await eventBus2.emit({
      name: "made-to-order.balance-requested",
      data: {
        order_id: req.params.orderId,
        payment_request_id: open.id,
        reminder_token: now.toISOString(),
      },
    })

    productionOrder = await madeToOrder.updateProductionPaymentRequests({
      id: open.id,
      status: "sent",
      sent_at: now,
      notification_sent_at: now,
    } as any)

    res.status(200).json({ reminded: true, payment_url: open.payment_url ?? null })
    return
  }

  /*
   * „Zaplaceno na místě" (docs/zaplaceno-na-miste.md). Jde v KTERÉKOLI živé
   * fázi i u už vyzvednuté/odeslané objednávky (#31: odeslána s nezaplaceným
   * doplatkem) — jediná podmínka je, že zakázka není zrušená a něco zbývá.
   * Celý tok (nativní zápis + žádost + event → e-mail + faktura) je v
   * lib/balance-settlement; tady jen validace vstupu a česká hláška.
   */
  if (body.action === "settle_balance_offline") {
    if (!isOfflineSettlementMethod(body.method)) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "Způsob platby musí být hotově, kartou v provozovně nebo převodem na účet."
      )
    }
    const result = await settleBalanceOffline(req.scope, {
      order_id: req.params.orderId,
      production_order_id: productionOrder.id,
      method: body.method,
      amount: body.amount ?? null,
      note: body.note ?? null,
      actor: (req as any).auth_context?.actor_id || null,
    })
    if (!result.settled) {
      res.status(200).json({
        ...result,
        message: "Zakázka je zaplacená — není co zaznamenat.",
      })
      return
    }
    res.status(200).json({
      ...result,
      message: `Doplatek ${formatMoney(result.amount, result.currency_code)} zaznamenán (${
        OFFLINE_METHOD_LABELS[result.method]
      }). Faktura a potvrzení odešly zákazníkovi.`,
    })
    return
  }

  if (body.action === "cancel") {
    requireStage(productionOrder.stage, [
      "specification_pending",
      "confirmed",
      "in_production",
      "awaiting_balance",
    ])
    /*
     * Pojistka proti skryté refundaci (docs/reklamace-a-zruseni.md §3): dokud
     * má objednávka zachyceno − vráceno > 0 (typicky záloha), zakázku zrušit
     * nejde — `cancelOrderWorkflow` níž by peníze vrátil sám a potichu, bez
     * protokolu a dobropisu. Vrácení zálohy se vyřídí v Reklamace a zrušení,
     * pak jde zakázka zrušit. Kontrola je PŘED první změnou, ať se výroba
     * nezruší napůl.
     */
    await assertNoMoneyLeft(req.scope, req.params.orderId)
    // Kolik se zákazníkovi vrátilo: pojistka výš prošla, takže zbývá 0 a
    // vráceno = všechno zachycené (Z7: ruší prodávající → vrací se vše).
    const moneyBefore = await loadOrderMoney(req.scope, req.params.orderId).catch(() => null)
    // Výrobní strana (fáze `cancelled`, nezaplacené žádosti o platbu, event)
    // sdílená s „Zrušit zakázku" v Reklamace a zrušení (lib/production-cancel).
    // Zrušení z tohoto tlačítka = rozhodnutí majitelky (`seller`, Z7); fáze
    // před/po zahájení podle odeslaného e-mailu Z3.
    productionOrder = await cancelProductionStage(req.scope, {
      productionOrder,
      orderId: req.params.orderId,
      cancellation: {
        cancelled_by: "seller",
        cancellation_refund_amount: moneyBefore ? moneyBefore.state.refunded : null,
      },
    })
    /*
     * Zakázka = položka (§ 0c): když v objednávce zbývá jiná živá zakázka
     * nebo běžné zboží, objednávka se NEruší — zruší se jen tato zakázka,
     * její otevřená kolekce doplatku zmizí (jinak by držela zbytek na bráně
     * odeslání) a řádek odebere majitelka úpravou / Reklamace a zrušení.
     */
    const siblings = (await listCommissionsOfOrder(req.scope, req.params.orderId)).filter(
      (candidate) => candidate.id !== productionOrder.id && candidate.stage !== "cancelled"
    )
    const orderForLines = await loadOrder(req)
    const otherGoods = ((orderForLines.items ?? []) as any[]).filter(
      (item) =>
        item &&
        !isServiceLine(item) &&
        item.id !== productionOrder.line_item_id &&
        (productionOrder.line_item_id || !(item.metadata as any)?.made_to_order)
    )
    if (siblings.length || otherGoods.length) {
      const openBalance = findOpenBalanceCollection(orderForLines, productionOrder.id)
      if (openBalance?.id && openBalance.metadata?.production_order_id === productionOrder.id) {
        await deleteOrderPaymentCollections(req.scope)
          .run({ input: { id: openBalance.id } as never })
          .catch(() => undefined)
      }
      res.status(200).json({
        production_order: productionOrder,
        message:
          "Zakázka zrušena. Objednávka zůstává — má další položky; zakázkový řádek odeberte úpravou objednávky nebo v Reklamace a zrušení.",
      })
      return
    }

    await setMerchantStage(req, req.params.orderId, "cancelled")

    /*
     * A cancelled commission has to SETTLE, not just change colour:
     *
     * 1. The native order is cancelled too — that fires `order.canceled`, and
     *    the existing subscriber mails the customer. Before this, the event
     *    below had no consumer and the customer heard nothing.
     * 2. A captured deposit becomes `refund_due` on the merchant-order state,
     *    so Objednávky+ shows „Vrátit rozdíl" and the money actually goes back.
     */
    await cancelOrderWorkflow(req.scope)
      .run({ input: { order_id: req.params.orderId } as never })
      .catch(() => {
        // Already-cancelled or unfulfillable native state must not undo the
        // production cancel above; the queue still shows the stage.
      })

    const cancelQuery = req.scope.resolve(ContainerRegistrationKeys.QUERY)
    const { data: cancelledOrders } = await cancelQuery.graph({
      entity: "order",
      fields: [
        "id",
        "currency_code",
        "metadata",
        "payment_collections.payments.id",
        "payment_collections.payments.captured_at",
        "payment_collections.payments.canceled_at",
        "payment_collections.payments.amount",
        "payment_collections.payments.refunds.amount",
      ],
      filters: { id: req.params.orderId },
    })
    const cancelledOrder = cancelledOrders[0] as any
    const capturedTotal = (cancelledOrder?.payment_collections ?? [])
      .flatMap((collection: any) => collection?.payments ?? [])
      .filter((payment: any) => payment?.captured_at && !payment?.canceled_at)
      .reduce((sum: number, payment: any) => {
        // `toNumber`, not bare Number() — query.graph hands amounts back
        // BigNumber-shaped, and Number({value}) is NaN → a silently skipped refund.
        const refunded = (payment?.refunds ?? []).reduce(
          (part: number, refund: any) => part + (toNumber(refund?.amount) || 0),
          0
        )
        return sum + Math.max(0, (toNumber(payment?.amount) || 0) - refunded)
      }, 0)

    if (capturedTotal > 0 && cancelledOrder) {
      const orderModule = req.scope.resolve(Modules.ORDER) as any
      await orderModule.updateOrders([
        {
          id: cancelledOrder.id,
          metadata: {
            ...((cancelledOrder.metadata as Record<string, unknown>) ?? {}),
            refund_due: {
              amount: Math.round(capturedTotal * 100) / 100,
              currency_code: cancelledOrder.currency_code ?? "czk",
              reason: "mto_cancelled",
              created_at: new Date().toISOString(),
            },
          },
        },
      ])
    }
  }

  res.status(200).json({ production_order: productionOrder })
}

