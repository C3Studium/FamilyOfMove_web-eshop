import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { outstandingFor } from "../../../../lib/balance-payment"
import { commissionMoney } from "../../../../lib/made-to-order/commission-money"
import { isPersonalPickupOrder } from "../../../../lib/personal-pickup"
import { MADE_TO_ORDER_MODULE } from "../../../../modules/made-to-order"
import type MadeToOrderModuleService from "../../../../modules/made-to-order/service"
import { isAgreedPriceCommission } from "../../../../lib/made-to-order/agreed-price"
import { toNumber } from "../../../../lib/amount"

/**
 * The commissions queue (§7.2, §22).
 *
 * Read-only for now: **P6-1** adds the per-stage actions on top of this. What
 * it already answers is the question vývojář asked for — how much of the agreed
 * price has actually been paid — because a commission is the one order type
 * where „paid" is a spectrum rather than a yes/no, and she cannot judge the
 * next step without seeing where on it a given piece sits.
 *
 * Money comes from the module's own payment-request snapshots, never from
 * re-deriving what the customer owes.
 */

const asPositiveInt = (value: unknown, fallback: number) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback
}

/** Stage order as she works through them, terminal stages last. */
export const PRODUCTION_STAGE_ORDER = [
  "specification_pending",
  "confirmed",
  "in_production",
  "awaiting_balance",
  "ready_to_ship",
  "completed",
  "cancelled",
] as const

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const service = req.scope.resolve<MadeToOrderModuleService>(
    MADE_TO_ORDER_MODULE
  )
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)

  const limit = Math.min(asPositiveInt(req.query.limit, 100), 200)
  const offset = asPositiveInt(req.query.offset, 0)
  const stage =
    typeof req.query.stage === "string" &&
    (PRODUCTION_STAGE_ORDER as readonly string[]).includes(req.query.stage)
      ? req.query.stage
      : undefined

  const [productionOrders, count] = await service.listAndCountProductionOrders(
    (stage ? { stage } : {}) as never,
    {
      take: limit,
      skip: offset,
      order: { created_at: "DESC" },
      relations: ["payment_requests"],
    }
  )

  const orderIds = (productionOrders as any[]).map(
    (production) => production.order_id
  )

  // The commission stores no customer data of its own — it is an overlay on a
  // native order, which is where the person and the order number live.
  const { data: orders } = orderIds.length
    ? await query.graph({
        entity: "order",
        fields: [
          "id",
          "display_id",
          "email",
          "created_at",
          "customer.first_name",
          "customer.last_name",
          "shipping_methods.data",
        ],
        filters: { id: orderIds },
      })
    : { data: [] as any[] }

  const orderById = new Map((orders as any[]).map((order) => [order.id, order]))

  const rows = (productionOrders as any[]).map((production) => {
    const requests = production.payment_requests || []
    const paid = requests
      .filter((request: any) => request?.status === "paid")
      .reduce((sum: number, request: any) => sum + toNumber(request.amount), 0)
    const agreed = toNumber(production.agreed_total ?? production.original_total)
    const surcharge = toNumber(production.surcharge)
    const order = orderById.get(production.order_id)

    const name = [order?.customer?.first_name, order?.customer?.last_name]
      .filter(Boolean)
      .join(" ")
      .trim()

    const openBalance = requests.find(
      (request: any) =>
        request?.type === "balance" &&
        ["draft", "pending", "sent"].includes(request?.status)
    )

    const money = commissionMoney(production, requests)
    const siblings = (productionOrders as any[]).filter(
      (candidate) => candidate.order_id === production.order_id
    ).length

    return {
      id: production.id,
      order_id: production.order_id,
      display_id: order?.display_id ?? null,
      customer_name: name || order?.email || null,
      created_at: order?.created_at ?? production.created_at,
      stage: production.stage,
      // Cena po domluvě (lib/made-to-order/agreed-price.ts) — fronta Zakázek
      // nemusí kvůli štítku dočítat detail každé objednávky.
      price_on_request: isAgreedPriceCommission(production),
      currency_code: String(production.currency_code || "czk"),
      // Zakázka = položka (§ 0c): řádek fronty = jedna zakázka, s názvem položky.
      // Legacy zakázka (celá objednávka) má `line_item_id` null a název chybí.
      line_item_id: production.line_item_id ?? null,
      line_title: production.line_title ?? null,
      line_quantity:
        production.line_quantity === null || production.line_quantity === undefined
          ? null
          : toNumber(production.line_quantity),
      item_total: money.item_total,
      item_outstanding: money.item_outstanding,
      carries_order_extras: money.carries_order_extras,
      /** Kolik zakázek má objednávka na této stránce (orientace: „1 ze 2"). */
      commissions_in_order: siblings,

      // The money picture, which is the whole point of this list.
      agreed_total: agreed,
      surcharge,
      paid_total: paid,
      // Včetně příplatku — stejná definice dluhu jako brána odeslání a výzva
      // k doplacení (`outstandingFor`). `agreed − paid` příplatek vynechávalo,
      // takže fronta hlásila „zaplaceno", zatímco zákazník ještě dlužil.
      outstanding: outstandingFor(production, requests),
      deposit_percentage: toNumber(production.deposit_percentage),
      // Smluvní záloha, e-mail Z3 a výsledek zrušení (LEGAL_AUDIT § 0) — pro
      // řádek fronty, ať je vidět, od kdy je záloha nevratná a kdo zrušil.
      deposit_amount:
        production.deposit_amount === null || production.deposit_amount === undefined
          ? null
          : toNumber(production.deposit_amount),
      production_start_notified_at: production.production_start_notified_at ?? null,
      cancelled_by: production.cancelled_by ?? null,
      cancellation_phase: production.cancellation_phase ?? null,
      cancellation_refund_amount:
        production.cancellation_refund_amount === null ||
        production.cancellation_refund_amount === undefined
          ? null
          : toNumber(production.cancellation_refund_amount),
      confirmation_pdf_url: production.confirmation_pdf_url ?? null,
      confirmation_sent_at: production.confirmation_sent_at ?? null,
      has_open_balance_request: Boolean(openBalance),
      balance_requested_at: production.balance_requested_at ?? null,

      estimated_completion_at: production.estimated_completion_at ?? null,
      customer_note: production.customer_note ?? null,
      internal_note: production.internal_note ?? null,
      // „Zaplaceno na místě" jen u osobního odběru.
      is_personal_pickup: isPersonalPickupOrder(order),
    }
  })

  // Counts for every stage, so the page can label its sections without
  // loading each one.
  const summaryEntries = await Promise.all(
    PRODUCTION_STAGE_ORDER.map(async (item) => {
      const [, stageCount] = await service.listAndCountProductionOrders(
        { stage: item } as never,
        { take: 1 }
      )
      return [item, stageCount] as const
    })
  )

  res.status(200).json({
    production_orders: rows,
    count,
    limit,
    offset,
    summary: Object.fromEntries(summaryEntries),
  })
}
