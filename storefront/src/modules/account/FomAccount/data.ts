import "server-only"

/*
 * Data účtu pro route (server): kdo je přihlášený (Medusa, nebo předváděcí
 * účet) a objednávky e-shopu převedené na `OrderView`.
 */
import type { HttpTypes } from "@medusajs/types"

import { retrieveCustomer } from "@lib/data/customer"
import { retrieveCustomerPhoto } from "@lib/data/customer-photo"
import { listOrders } from "@lib/data/orders"

import { DEMO_ORDERS, DEMO_PEOPLE } from "./demoData"
import { getDemoMode } from "./demo-session"
import type { AccountUser, OrderStatus, OrderView } from "./types"

export type AccountSession =
  | { kind: "customer"; customer: HttpTypes.StoreCustomer; user: AccountUser; verified: boolean }
  | { kind: "demo"; user: AccountUser }
  | { kind: "none" }

/** Částka z Medusy — číslo, řetězec, nebo BigNumber objekt. */
const num = (v: unknown): number => {
  if (typeof v === "number") return v
  if (typeof v === "string") return Number(v) || 0
  if (v && typeof v === "object") {
    const o = v as { numeric_?: unknown; value?: unknown; numeric?: unknown }
    return num(o.numeric_ ?? o.numeric ?? o.value)
  }
  return 0
}

export function userFromCustomer(c: HttpTypes.StoreCustomer, photoUrl: string | null): AccountUser {
  const addr = c.addresses?.find((a) => a.is_default_billing) ?? c.addresses?.[0]
  const meta = (c.metadata ?? {}) as Record<string, unknown>
  return {
    first: c.first_name ?? "",
    last: c.last_name ?? "",
    email: c.email ?? "",
    phone: c.phone ?? addr?.phone ?? "",
    photoUrl,
    mode: "real",
    address: {
      id: addr?.id ?? null,
      street: addr?.address_1 ?? "",
      zip: addr?.postal_code ?? "",
      city: addr?.city ?? "",
      country: addr?.country_code ?? "",
      company: addr?.company ?? "",
    },
    ico: typeof meta.ico === "string" ? meta.ico : "",
  }
}

export function demoUser(mode: "full" | "new"): AccountUser {
  const p = DEMO_PEOPLE[mode]
  return {
    first: p.first,
    last: p.last,
    email: p.email,
    phone: p.phone,
    photoUrl: null,
    mode,
    address: { id: null, street: p.street, zip: p.zip, city: p.city, country: "cz", company: "" },
    ico: "",
  }
}

/** Přihlášený zákazník Medusy, jinak předváděcí účet (jen NEXT_PUBLIC_DEMO=1), jinak nikdo. */
export async function getAccountSession(): Promise<AccountSession> {
  const customer = await retrieveCustomer().catch(() => null)
  if (customer) {
    const photo = await retrieveCustomerPhoto().catch(() => null)
    return {
      kind: "customer",
      customer,
      user: userFromCustomer(customer, photo?.url ?? null),
      verified: Boolean(customer.metadata?.email_verified),
    }
  }
  const demo = await getDemoMode()
  if (demo) return { kind: "demo", user: demoUser(demo) }
  return { kind: "none" }
}

const statusOf = (o: Record<string, any>): OrderStatus => {
  const s = String(o.status ?? "")
  const f = String(o.fulfillment_status ?? "")
  if (s === "canceled" || f === "canceled") return "cancel"
  if (f === "returned" || f === "partially_returned") return "ret"
  if (f === "delivered" || s === "completed") return "done"
  if (f === "shipped" || f === "partially_shipped" || f === "partially_delivered") return "ship"
  return "new"
}

const paymentOf = (o: Record<string, any>) => {
  const p = String(o.payment_status ?? "")
  if (p === "captured" || p === "partially_captured") return "Zaplaceno"
  if (p === "refunded" || p === "partially_refunded") return "Vráceno"
  if (p === "authorized") return "Zaplaceno (čeká na stržení)"
  return "Čeká na platbu"
}

export function toOrderView(order: HttpTypes.StoreOrder): OrderView {
  const o = order as unknown as Record<string, any>
  const ship = (o.shipping_methods ?? [])[0]
  return {
    id: order.id,
    no: `#${order.display_id ?? order.id.slice(-6)}`,
    date: new Date(order.created_at ?? Date.now()).toISOString(),
    status: statusOf(o),
    lines: (order.items ?? []).map((it) => {
      const i = it as unknown as Record<string, any>
      return {
        id: it.id,
        title: it.product_title ?? it.title ?? "",
        variant: it.variant_title && it.variant_title !== "Default variant" ? it.variant_title : "",
        qty: num(i.detail?.quantity ?? it.quantity) || 1,
        total: num(i.total ?? i.subtotal ?? num(it.unit_price) * num(it.quantity)),
        thumb: it.thumbnail ?? null,
        variantId: it.variant_id ?? null,
      }
    }),
    shipping: { label: ship?.name ?? "Doprava", price: num(ship?.total ?? ship?.amount) },
    payment: paymentOf(o),
    total: num(o.total),
    currency: order.currency_code ?? "czk",
    detailHref: `/account/orders/details/${order.id}`,
  }
}

/** Objednávky přihlášeného (Medusa) nebo předváděcího účtu; `null` = bez přístupu. */
export async function loadOrders(session: AccountSession, limit = 20): Promise<OrderView[] | null> {
  if (session.kind === "demo") return session.user.mode === "full" ? DEMO_ORDERS : []
  if (session.kind !== "customer") return null
  const orders = await listOrders(limit, 0).catch(() => null)
  return orders ? orders.map(toOrderView) : null
}
