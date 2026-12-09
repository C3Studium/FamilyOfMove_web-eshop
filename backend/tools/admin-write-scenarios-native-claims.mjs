// Scénáře pro `admin-write-check.mjs` — nativní reklamace a výměny Medusy
// (`/admin/claims/**`, `/admin/exchanges/**`, díl „returns“). Přípravky jako u vratek.

import { shipped, LOCATION, RETURN_OPTION, common as rcommon } from "./admin-write-scenarios-returns.mjs"
import { SO } from "./admin-write-scenarios-fulfil.mjs"

const V1 = "variant_01M915NG5R9RHN9EBJ0JG2TGKE"

const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
  return r.body
}

const common = { ...rcommon, area: "nclaims" }

async function actionOf(a, fx, type) {
  const { rows } = await a.db.query(
    `select a.id from order_change_action a join order_change c on c.id = a.order_change_id
      where c.order_id = $1 and c.status in ('pending', 'requested') and a.action = $2 and a.deleted_at is null order by a.created_at desc limit 1`,
    [fx.order, type],
  )
  return rows[0]?.id
}

// ── reklamace ────────────────────────────────────────────────────────────────────
async function claimBegun(a, type = "replace") {
  const fx = await shipped(a)
  const c = ok(await a.api("POST", "/admin/claims", { type, order_id: fx.order, description: "Reklamace" }), "claim").claim
  return { ...fx, claim: c.id }
}
const C = (api, fx, p, body = {}, method = "POST") => api(method, `/admin/claims/${fx.claim}${p}`, body)

async function claimWithItems(a, type) {
  const fx = await claimBegun(a, type)
  ok(await C(a.api, fx, "/claim-items", { items: [{ id: fx.items[1].id, quantity: 1, reason: "production_failure" }] }), "claim-items")
  return { ...fx, writeOff: await actionOf(a, fx, "WRITE_OFF_ITEM") }
}

export const nativeClaimScenarios = [
  { ...common, name: "reklamace: založit (výměna)", fixture: (a) => shipped(a), action: ({ api, fx }) => api("POST", "/admin/claims", { type: "replace", order_id: fx.order, description: "Prasklé", internal_note: "pozn." }) },
  { ...common, name: "reklamace: založit (vrácení peněz)", fixture: (a) => shipped(a), action: ({ api, fx }) => api("POST", "/admin/claims", { type: "refund", order_id: fx.order }) },
  { ...common, name: "reklamace: reklamované položky", fixture: (a) => claimBegun(a), action: ({ api, fx }) => C(api, fx, "/claim-items", { items: [{ id: fx.items[1].id, quantity: 1, reason: "production_failure", description: "rozbité" }] }) },
  { ...common, name: "reklamace: reklamovaná položka změnit a odebrat", fixture: (a) => claimWithItems(a), action: async ({ api, fx }) => [await api("POST", `/admin/claims/${fx.claim}/claim-items/${fx.writeOff}`, { quantity: 2, internal_note: "dvě" }), await api("DELETE", `/admin/claims/${fx.claim}/claim-items/${fx.writeOff}`)] },
  { ...common, name: "reklamace: vracené položky (inbound)", fixture: (a) => claimWithItems(a), action: async ({ api, fx }) => C(api, fx, "/inbound/items", { items: [{ id: fx.items[1].id, quantity: 1 }], location_id: await LOCATION(api) }) },
  { ...common, name: "reklamace: nové položky (outbound)", fixture: (a) => claimWithItems(a), action: ({ api, fx }) => C(api, fx, "/outbound/items", { items: [{ variant_id: V1, quantity: 1 }] }) },
  { ...common, name: "reklamace: doprava vratky a odeslání", fixture: async (a) => {
      const fx = await claimWithItems(a)
      ok(await C(a.api, fx, "/inbound/items", { items: [{ id: fx.items[1].id, quantity: 1 }], location_id: await LOCATION(a.api) }), "inbound")
      return { ...fx, option: await RETURN_OPTION(a) }
    }, action: async ({ api, fx }) => [await C(api, fx, "/inbound/shipping-method", { shipping_option_id: fx.option }), await C(api, fx, "/outbound/shipping-method", { shipping_option_id: SO.address, custom_amount: 0 })] },
  { ...common, name: "reklamace: potvrdit (odepsáno + vratka)", fixture: async (a) => {
      const fx = await claimWithItems(a)
      ok(await C(a.api, fx, "/inbound/items", { items: [{ id: fx.items[1].id, quantity: 1 }], location_id: await LOCATION(a.api) }), "inbound")
      return fx
    }, action: ({ api, fx }) => C(api, fx, "/request", {}) },
  { ...common, name: "reklamace: zrušit rozpracovanou", fixture: (a) => claimWithItems(a), action: ({ api, fx }) => C(api, fx, "/request", undefined, "DELETE") },
  { ...common, name: "reklamace: zrušit potvrzenou", fixture: async (a) => { const fx = await claimWithItems(a, "refund"); ok(await C(a.api, fx, "/request", {}), "request"); return fx }, action: ({ api, fx }) => C(api, fx, "/cancel", {}) },
]

// ── výměny ──────────────────────────────────────────────────────────────────────
async function exchangeBegun(a) {
  const fx = await shipped(a)
  const e = ok(await a.api("POST", "/admin/exchanges", { order_id: fx.order }), "exchange").exchange
  return { ...fx, exchange: e.id }
}
const E = (api, fx, p, body = {}, method = "POST") => api(method, `/admin/exchanges/${fx.exchange}${p}`, body)

async function exchangeWithItems(a) {
  const fx = await exchangeBegun(a)
  ok(await E(a.api, fx, "/inbound/items", { items: [{ id: fx.items[1].id, quantity: 1 }], location_id: await LOCATION(a.api) }), "inbound")
  ok(await E(a.api, fx, "/outbound/items", { items: [{ variant_id: V1, quantity: 1 }] }), "outbound")
  return { ...fx, add: await actionOf(a, fx, "ITEM_ADD"), ret: await actionOf(a, fx, "RETURN_ITEM") }
}

nativeClaimScenarios.push(
  { ...common, name: "výměna: založit", fixture: (a) => shipped(a), action: ({ api, fx }) => api("POST", "/admin/exchanges", { order_id: fx.order, description: "Jiná barva" }) },
  { ...common, name: "výměna: vracené položky", fixture: (a) => exchangeBegun(a), action: async ({ api, fx }) => E(api, fx, "/inbound/items", { items: [{ id: fx.items[1].id, quantity: 1 }], location_id: await LOCATION(api) }) },
  { ...common, name: "výměna: nové položky", fixture: (a) => exchangeBegun(a), action: ({ api, fx }) => E(api, fx, "/outbound/items", { items: [{ variant_id: V1, quantity: 1 }] }) },
  { ...common, name: "výměna: nová položka změnit a odebrat", fixture: (a) => exchangeWithItems(a), action: async ({ api, fx }) => [await api("POST", `/admin/exchanges/${fx.exchange}/outbound/items/${fx.add}`, { quantity: 2 }), await api("DELETE", `/admin/exchanges/${fx.exchange}/outbound/items/${fx.add}`)] },
  { ...common, name: "výměna: potvrdit", fixture: (a) => exchangeWithItems(a), action: ({ api, fx }) => E(api, fx, "/request", {}) },
  { ...common, name: "výměna: zrušit rozpracovanou", fixture: (a) => exchangeWithItems(a), action: ({ api, fx }) => E(api, fx, "/request", undefined, "DELETE") },
  { ...common, name: "výměna: zrušit potvrzenou", fixture: async (a) => { const fx = await exchangeWithItems(a); ok(await E(a.api, fx, "/request", {}), "request"); return fx }, action: ({ api, fx }) => E(api, fx, "/cancel", {}) },
)

// ── potvrzení s dopravou vratky (rs/feat-admin): poskytovatel projektu vratnou expedici
// neumí → 500 a osiřelá adresa expedice (jako u vratky) ────────────────────────────
nativeClaimScenarios.push(
  { ...common, ignoreTables: ["notification"], name: "reklamace: potvrdit s dopravou vratky (vratná expedice → 500)", fixture: async (a) => {
      const fx = await claimWithItems(a)
      ok(await C(a.api, fx, "/inbound/items", { items: [{ id: fx.items[1].id, quantity: 1 }], location_id: await LOCATION(a.api) }), "inbound")
      ok(await C(a.api, fx, "/inbound/shipping-method", { shipping_option_id: await RETURN_OPTION(a) }), "doprava vratky")
      return fx
    }, action: ({ api, fx }) => C(api, fx, "/request", {}) },
  { ...common, ignoreTables: ["notification"], name: "výměna: potvrdit s dopravou vratky (vratná expedice → 500)", fixture: async (a) => {
      const fx = await exchangeWithItems(a)
      ok(await E(a.api, fx, "/inbound/shipping-method", { shipping_option_id: await RETURN_OPTION(a) }), "doprava vratky")
      return fx
    }, action: ({ api, fx }) => E(api, fx, "/request", {}) },
)
nativeClaimScenarios.push(
  { ...common, name: "reklamace: nové položky s vlastní cenou (unit_price)", fixture: (a) => claimWithItems(a), action: ({ api, fx }) => C(api, fx, "/outbound/items", { items: [{ variant_id: V1, quantity: 2, unit_price: 99.5 }] }) },
  { ...common, name: "výměna: nové položky s vlastní cenou (unit_price 0)", fixture: (a) => exchangeBegun(a), action: ({ api, fx }) => E(api, fx, "/outbound/items", { items: [{ variant_id: V1, quantity: 1, unit_price: 0 }] }) },
)
