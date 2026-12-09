import { test } from "node:test"
import assert from "node:assert/strict"
import { SHOP_SERVER_HEADER, isProxiedStorePath, withShopServerHeader } from "../../shop-server"

const env = {
  MEDUSA_BACKEND_URL: "http://backend.railway.internal:8080",
  NEXT_PUBLIC_MEDUSA_BACKEND_URL: "https://admin.eshop.example",
  SERVICE_PAIR_SECRET: "tajne",
} as unknown as NodeJS.ProcessEnv

test("požadavek na backend (soukromá i veřejná adresa) dostane hlavičku serveru webu", () => {
  for (const url of ["http://backend.railway.internal:8080/store/carts", "https://admin.eshop.example/store/regions"]) {
    const init = withShopServerHeader(url, { headers: { "x-publishable-api-key": "pk" } }, env)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get(SHOP_SERVER_HEADER), "tajne")
    assert.equal(headers.get("x-publishable-api-key"), "pk")
  }
})

test("jinam (Resend, R2, ComGate) hlavička nikdy neodejde", () => {
  for (const url of ["https://api.resend.com/emails", "https://img.eshop.example/a.jpg", "https://admin.eshop.example.evil.cz/store"]) {
    const init = withShopServerHeader(url, { headers: {} }, env)
    assert.equal(new Headers(init?.headers).get(SHOP_SERVER_HEADER), null)
  }
})

test("bez tajemství se nic nepřidává", () => {
  const init = withShopServerHeader("https://admin.eshop.example/store/x", undefined, { ...env, SERVICE_PAIR_SECRET: "" } as NodeJS.ProcessEnv)
  assert.equal(new Headers(init?.headers).get(SHOP_SERVER_HEADER), null)
})

test("prohlížeč smí přes web jen na pět vyjmenovaných cest", () => {
  assert.equal(isProxiedStorePath("POST", ["store", "withdrawals"]), true)
  assert.equal(isProxiedStorePath("POST", ["store", "contact"]), true)
  assert.equal(isProxiedStorePath("POST", ["store", "reviews", "rev_01ABC", "report"]), true)
  assert.equal(isProxiedStorePath("POST", ["store", "consent-log"]), true)
  assert.equal(isProxiedStorePath("GET", ["store", "navod", "klipy"]), true)
  assert.equal(isProxiedStorePath("GET", ["store", "withdrawals"]), false)
  assert.equal(isProxiedStorePath("POST", ["store", "carts"]), false)
  assert.equal(isProxiedStorePath("POST", ["store", "reviews", "..", "report"]), false)
  assert.equal(isProxiedStorePath("GET", ["admin", "orders"]), false)
})
