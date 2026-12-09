// Testovací stavy objednávek pro admin díl 2 (srovnání Medusa ↔ Rust v admin-check.mjs).
//
//   node backend-rs/tools/admin-orders-fixtures.mjs            # založí, když chybí (stav v backend-rs/target/)
//   node backend-rs/tools/admin-orders-fixtures.mjs --fresh    # založí znovu
//
// Všechno přes API Medusy (:9000) jako orders-fixtures.mjs: objednávky košíkem (osobní odběr,
// platba při odběru — žádná skutečná platba, Česká pošta ani iDoklad), pak admin API:
// zachycení + částečná expedice + částečné vrácení peněz, doručeno + vratka (požadovaná
// i přijatá), reklamace, výměna, rozpracovaná úprava objednávky (náhled = změna) a koncept
// objednávky. Prefix e-mailů `rs-admin2+<čas>-…@localhost.test`.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { adminToken, client, placeOrder, publishableKey } from "./orders-fixtures.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
export const STATE_FILE = path.resolve(here, "../target/admin-orders-fixtures.json")
const A = process.env.MEDUSA_URL || "http://localhost:9000"
const log = (...a) => console.log("[admin-fixtures]", ...a)

const V = { regular1: "variant_01M915NG5R9RHN9EBJ0JG2TGKE", regular2: "variant_01M915GZTP0Y01GFDBSARQKDGG", regular3: "variant_01M915NH47P5QMKCHA7PZTBYWW" }
const PICKUP = "so_01M915GZ3KPC0N2T89EE11HAMC"

async function create() {
  const admin = await adminToken()
  const store = client(await publishableKey(admin))
  const h = { authorization: `Bearer ${admin}`, "content-type": "application/json" }
  const api = async (method, p, body) => {
    const r = await fetch(`${A}${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${text.slice(0, 300)}`)
    return text ? JSON.parse(text) : {}
  }
  const stamp = Date.now()
  const region = (await store.get("/store/regions?fields=id,currency_code")).regions.find((r) => r.currency_code === "czk").id
  const order = (n, lines) =>
    placeOrder(store, { email: `rs-admin2+${stamp}-${n}@localhost.test`, region, lines, shipping: PICKUP, provider: "pp_osobni-odber_pickup" })
  const capture = async (id) => {
    const { order: o } = await api("GET", `/admin/orders/${id}?fields=id,*items,*payment_collections.payments`)
    for (const pc of o.payment_collections) for (const p of pc.payments) if (!p.captured_at) await api("POST", `/admin/payments/${p.id}/capture`, {})
    return o
  }
  const fulfill = async (id, items) => {
    await api("POST", `/admin/orders/${id}/fulfillments`, { items })
    const { order: o } = await api("GET", `/admin/orders/${id}?fields=id,*fulfillments`)
    return o.fulfillments.filter((f) => !f.canceled_at).at(-1)
  }
  const deliveredOrder = async (n) => {
    const id = await order(n, [{ variant_id: V.regular1, quantity: 2 }, { variant_id: V.regular3, quantity: 1 }])
    const o = await capture(id)
    const goods = o.items.filter((i) => i.variant_id)
    const ful = await fulfill(id, goods.map((i) => ({ id: i.id, quantity: i.quantity })))
    await api("POST", `/admin/orders/${id}/fulfillments/${ful.id}/mark-as-delivered`, {})
    return { id, goods }
  }
  const state = { stamp, orders: {} }
  const step = async (name, fn) => {
    try {
      state.orders[name] = await fn()
      log(name, state.orders[name])
    } catch (e) {
      log(`${name} se nepovedlo:`, e.message)
    }
  }
  // 1) zachyceno, částečně vyexpedováno, částečně vráceno peněz
  await step("partialRefund", async () => {
    const id = await order("refund", [{ variant_id: V.regular1, quantity: 2 }, { variant_id: V.regular2, quantity: 1 }])
    const o = await capture(id)
    const first = o.items.find((i) => i.variant_id)
    await fulfill(id, [{ id: first.id, quantity: 1 }])
    const pay = o.payment_collections[0].payments[0]
    await api("POST", `/admin/payments/${pay.id}/refund`, { amount: 100 })
    return id
  })
  // 2) doručeno + vratka požadovaná
  await step("returnRequested", async () => {
    const { id, goods } = await deliveredOrder("ret-req")
    const { return: ret } = await api("POST", "/admin/returns", { order_id: id })
    const reasons = (await api("GET", "/admin/return-reasons?limit=1")).return_reasons
    await api("POST", `/admin/returns/${ret.id}/request-items`, { items: [{ id: goods[0].id, quantity: 1, ...(reasons[0] ? { reason_id: reasons[0].id } : {}) }] })
    await api("POST", `/admin/returns/${ret.id}/request`, {})
    return id
  })
  // 3) doručeno + vratka přijatá
  await step("returnReceived", async () => {
    const { id, goods } = await deliveredOrder("ret-rec")
    const { return: ret } = await api("POST", "/admin/returns", { order_id: id })
    await api("POST", `/admin/returns/${ret.id}/request-items`, { items: [{ id: goods[0].id, quantity: 1 }] })
    await api("POST", `/admin/returns/${ret.id}/request`, {})
    await api("POST", `/admin/returns/${ret.id}/receive`, {})
    await api("POST", `/admin/returns/${ret.id}/receive-items`, { items: [{ id: goods[0].id, quantity: 1 }] })
    await api("POST", `/admin/returns/${ret.id}/receive/confirm`, {})
    return id
  })
  // 4) reklamace (vrácení peněz za kus)
  await step("claim", async () => {
    const { id, goods } = await deliveredOrder("claim")
    const { claim } = await api("POST", "/admin/claims", { type: "refund", order_id: id })
    await api("POST", `/admin/claims/${claim.id}/inbound/items`, { items: [{ id: goods[0].id, quantity: 1 }] })
    await api("POST", `/admin/claims/${claim.id}/request`, {})
    return id
  })
  // 5) výměna (kus za jiný)
  await step("exchange", async () => {
    const { id, goods } = await deliveredOrder("exchange")
    const { exchange } = await api("POST", "/admin/exchanges", { order_id: id })
    await api("POST", `/admin/exchanges/${exchange.id}/inbound/items`, { items: [{ id: goods[1].id, quantity: 1 }] })
    await api("POST", `/admin/exchanges/${exchange.id}/outbound/items`, { items: [{ variant_id: V.regular2, quantity: 1 }] })
    await api("POST", `/admin/exchanges/${exchange.id}/request`, {})
    return id
  })
  // 6) rozpracovaná úprava objednávky (náhled počítá změnu)
  await step("pendingEdit", async () => {
    const id = await order("edit", [{ variant_id: V.regular1, quantity: 1 }])
    await api("POST", "/admin/order-edits", { order_id: id })
    await api("POST", `/admin/order-edits/${id}/items`, { items: [{ variant_id: V.regular3, quantity: 1 }] })
    return id
  })
  // 7) koncept objednávky
  await step("draft", async () => {
    const { draft_order } = await api("POST", "/admin/draft-orders", {
      email: `rs-admin2+${stamp}-draft@localhost.test`,
      region_id: region,
      items: [{ variant_id: V.regular1, quantity: 1 }],
    })
    return draft_order.id
  })
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
  return state
}

export async function loadAdminFixtures({ fresh = false } = {}) {
  return !fresh && fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : create()
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await loadAdminFixtures({ fresh: process.argv.includes("--fresh") }), null, 2))
}
