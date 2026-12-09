import { sdk } from "@lib/config"

import { getAuthHeaders, getCacheOptions } from "./cookies"
import {
  commissionsOf,
  type CommissionBalance,
  type CommissionCancellation,
  type CommissionCancelResult,
  type CommissionNote,
  type ProductionPaymentMode,
  type ProductionPaymentModeKind,
  type ProductionProfile,
} from "@lib/util/made-to-order"

/**
 * Server-side fetchers for the backend's made-to-order routes. Types and pure helpers live in
 * `@lib/util/made-to-order` so client components can use them without pulling `server-only`.
 */

export type {
  CommissionBalance,
  CommissionCancellation,
  CommissionCancelResult,
  CommissionNote,
  ProductionPaymentMode,
  ProductionProfile,
}

/** `{ production_profile: null }` for an ordinary product — the caller renders nothing. */
export const getProductionProfile = async (
  productId: string
): Promise<ProductionProfile | null> => {
  const next = { ...(await getCacheOptions("products")) }

  return sdk.client
    .fetch<{ production_profile: ProductionProfile | null }>(
      `/store/products/${productId}/production-profile`,
      { next, cache: "force-cache" }
    )
    .then(({ production_profile }) => production_profile ?? null)
    .catch(() => null)
}

export const getProductionPaymentMode = async (
  cartId: string
): Promise<ProductionPaymentMode | null> =>
  sdk.client
    .fetch<ProductionPaymentMode>(
      `/store/carts/${cartId}/production-payment-mode`,
      { cache: "no-store" }
    )
    .catch(() => null)

export const setProductionPaymentMode = async (
  cartId: string,
  mode: ProductionPaymentModeKind,
  /** Required for `custom`: the charge-now total the slider is sitting on. */
  amount?: number
): Promise<ProductionPaymentMode | null> =>
  sdk.client
    .fetch<ProductionPaymentMode>(
      `/store/carts/${cartId}/production-payment-mode`,
      {
        method: "POST",
        body: mode === "custom" ? { mode, amount } : { mode },
        cache: "no-store",
      }
    )
    .catch(() => null)

/**
 * Which order a ComGate payment session belongs to.
 *
 * After a balance payment, ComGate may return the customer to the fallback
 * `/{country}/payment/{session}/confirmed` (older links whose session carried no
 * `url_paid`). That path only knows the session id, so this resolves it to the
 * order the customer should land on. `null` when it cannot be mapped.
 */
/**
 * Stav doplatku zakázky — kolik je zaplaceno zálohou, kolik zbývá, odkaz na
 * doplacení. Pro Souhrn na potvrzení objednávky, aby u zakázky ukázal „jen
 * záloha" + tlačítko doplatit (doplatek žije v modulu zakázky, ne v objednávce).
 * Od auditu § 0 nese i smluvní zálohu, čas e-mailu „Zakázka je ve výrobě" (Z3),
 * fázi zrušení a odkaz na PDF Potvrzení zakázky (Z11) — tvar `CommissionBalance`
 * v `@lib/util/made-to-order`. `null` / `is_commission:false` = běžná objednávka.
 */
export const getCommissionBalance = async (
  orderId: string
): Promise<CommissionBalance | null> =>
  sdk.client
    .fetch<CommissionBalance>(`/store/made-to-order/${orderId}/balance`, {
      cache: "no-store",
    })
    .catch(() => null)

/**
 * Autorizace zrušení zakázky — stejně jako u `balance`: přihlášený zákazník
 * posílá JWT, host z e-mailového odkazu podepsaný `?token=` (týž token jako
 * reklamace, `getOrderAccessToken` / `lib/data/claims.ts`). Obojí se přibalí,
 * když je; backend rozhodne, co mu stačí.
 */
const commissionAuth = async (
  token?: string | null,
  /**
   * Která zakázka objednávky (Z-A „zakázka = položka"). Bez něj backend bere
   * první / jedinou — tak fungují starší odkazy i zpětně složená zakázka.
   */
  productionOrderId?: string | null
) => {
  const query: Record<string, string> = {}
  if (token) query.token = token
  if (productionOrderId) query.production_order_id = productionOrderId
  return {
    headers: { ...(await getAuthHeaders()) },
    ...(Object.keys(query).length ? { query } : {}),
  }
}

/**
 * Co by zrušení zakázky znamenalo TEĎ (Z4/Z5): fáze podle e-mailu o zahájení
 * výroby, kolik se vrátí a kolik zůstane provozovny. Částky počítá backend —
 * storefront je jen opíše. `null` = není zakázka nebo se nepovedlo načíst →
 * tlačítko se nenabídne.
 */
export const getCommissionCancellation = async (
  orderId: string,
  token?: string | null,
  productionOrderId?: string | null
): Promise<CommissionCancellation | null> =>
  sdk.client
    .fetch<CommissionCancellation>(
      `/store/made-to-order/${orderId}/cancellation`,
      { cache: "no-store", ...(await commissionAuth(token, productionOrderId)) }
    )
    .catch(() => null)

/**
 * Zrušení zakázky zákazníkem. Backend sám určí fázi (před / po e-mailu Z3),
 * spočítá refund a při 409 (už zrušeno) vrátí českou hlášku — ta se pošle
 * zákazníkovi tak, jak je. Vyhazuje, aby ji server action mohla přeložit.
 * `productionOrderId` ruší JEDNU zakázku objednávky, ostatní běží dál.
 */
export const cancelCommission = async (
  orderId: string,
  input: { reason?: string; productionOrderId?: string | null } = {},
  token?: string | null
): Promise<CommissionCancelResult> =>
  sdk.client.fetch<CommissionCancelResult>(
    `/store/made-to-order/${orderId}/cancel`,
    {
      method: "POST",
      body: {
        confirm: true,
        ...(input.productionOrderId
          ? { production_order_id: input.productionOrderId }
          : {}),
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      },
      cache: "no-store",
      ...(await commissionAuth(token)),
    }
  )

/**
 * Dorovnání doplatku po návratu z ComGate — „dokončovací" krok, který doplatku
 * chyběl. Volá se na stránce potvrzení objednávky, když se člověk vrací z platby
 * (`?platba=…`): dotáhne stav z brány a při zaplacení označí doplatek, zaúčtuje
 * a pošle potvrzení + fakturu. Idempotentní (bezpečné volat vícekrát).
 */
export const reconcileOrderBalance = async (
  orderId: string
): Promise<{ status: string } | null> =>
  sdk.client
    .fetch<{ status: string }>(
      `/store/made-to-order/${orderId}/reconcile-balance`,
      { method: "POST", cache: "no-store" }
    )
    .catch(() => null)

export const retrieveOrderIdByPaymentSession = async (
  sessionId: string
): Promise<string | null> =>
  sdk.client
    .fetch<{ order_id: string | null }>(
      `/store/made-to-order/payment-session/${sessionId}`,
      { cache: "no-store" }
    )
    .then(({ order_id }) => order_id ?? null)
    .catch(() => null)

/* ---------------------------------------------------------------------------
 * The brief: what the customer writes and photographs about a commission.
 * ------------------------------------------------------------------------ */

type UploadedFile = { id?: string; url: string }

/**
 * Uploads photos and hands back their URLs.
 *
 * Scoped by cart or order id — the route refuses without one — so this is not an open
 * uploader. Sent as base64 because the store namespace has no multipart middleware and a
 * handful of phone photos does not justify adding one in front of every store route.
 */
export const uploadCommissionMedia = async (
  scope: { cartId?: string; orderId?: string },
  files: { filename: string; mime_type: string; data: string }[]
): Promise<UploadedFile[]> =>
  sdk.client
    .fetch<{ files: UploadedFile[] }>(`/store/made-to-order/media`, {
      method: "POST",
      body: {
        ...(scope.cartId ? { cart_id: scope.cartId } : {}),
        ...(scope.orderId ? { order_id: scope.orderId } : {}),
        files,
      },
      cache: "no-store",
    })
    .then(({ files: uploaded }) => uploaded ?? [])
    .catch(() => [])

/**
 * The diary as the customer may see it: their own entries, plus what she opened up.
 *
 * `null` and `[]` mean different things and the caller depends on it: the route 404s for an
 * order that is not a commission, which becomes `null` — draw nothing. An empty array is a
 * zakázka nobody has written on yet, which still deserves somewhere to write.
 */
export const listCommissionNotes = async (
  orderId: string,
  /** Vlákno JEDNÉ zakázky (Z-A); bez něj vlákno objednávky jako dřív. */
  productionOrderId?: string | null
): Promise<CommissionNote[] | null> =>
  sdk.client
    .fetch<{ notes: CommissionNote[] }>(
      `/store/made-to-order/${orderId}/notes`,
      {
        cache: "no-store",
        ...(productionOrderId
          ? { query: { production_order_id: productionOrderId } }
          : {}),
      }
    )
    .then(({ notes }) => notes ?? [])
    .catch(() => null)

/**
 * Vlákna PER ZAKÁZKA (Z-A) pro objednávku s víc zakázkami: id
 * `production_order` → zápisy. `null`, když zakázka je jedna (nebo žádná) —
 * pak stačí vlákno objednávky (`listCommissionNotes(orderId)`), jako dřív.
 * Zakázka bez id (starý tvar) vlákno per zakázka mít nemůže.
 */
export const listCommissionNotesByCommission = async (
  orderId: string,
  balance: CommissionBalance | null
): Promise<Record<string, CommissionNote[]> | null> => {
  const commissions = commissionsOf(balance)
  if (commissions.length < 2) return null
  const entries = await Promise.all(
    commissions
      .map((commission) => commission.production_order_id)
      .filter((id): id is string => Boolean(id))
      .map(async (id) => [id, (await listCommissionNotes(orderId, id)) ?? []] as const)
  )
  return Object.fromEntries(entries)
}

/** Adds to the diary after the order exists — the brief keeps growing as the piece does. */
export const addCommissionNote = async (
  orderId: string,
  entry: { text?: string; image_urls?: string[] },
  productionOrderId?: string | null
): Promise<CommissionNote[] | null> =>
  sdk.client
    .fetch<{ notes: CommissionNote[] }>(
      `/store/made-to-order/${orderId}/notes`,
      {
        method: "POST",
        body: {
          ...entry,
          ...(productionOrderId ? { production_order_id: productionOrderId } : {}),
        },
        cache: "no-store",
      }
    )
    .then(({ notes }) => notes ?? [])
    .catch(() => null)
