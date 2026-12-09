import fs from "node:fs"
import path from "node:path"

/**
 * S3: cesty bez přihlášení (`allowUnauthenticated`) — host přijde z odkazu
 * v e-mailu. Každá MUSÍ ověřit podepsaný token (nebo vlastníka) jedním ze
 * známých dveřníků. Nová cesta bez něj tenhle test shodí dřív, než se nasadí.
 */
const API = path.resolve(__dirname, "..")
const GUARDS = [
  "verifyOrderAccessToken", // lib/order-access-link — HMAC id objednávky
  "loadOrderByToken", // lib/order-edit/token
  "loadCustomerOrder", // lib/made-to-order/customer-access — token nebo vlastník
  "loadReservationForSelfService", // kurzy: token rezervace nebo vlastník
]
/** Vědomé výjimky: založení rezervace kurzu (token teprve vzniká). */
const CREATES_ACCESS = new Set(["/store/courses/reservations"])

const matchers = (() => {
  const source = fs.readFileSync(path.join(API, "middlewares.ts"), "utf8")
  const found = new Set<string>()
  const re = /matcher:\s*"([^"]+)"[^}]*?allowUnauthenticated:\s*true/gs
  for (const m of source.matchAll(re)) found.add(m[1])
  return [...found]
})()

const routeFileOf = (matcher: string) =>
  path.join(API, ...matcher.split("/").filter(Boolean).map((part) => (part.startsWith(":") ? `[${part.slice(1)}]` : part)), "route.ts")

describe("cesty bez přihlášení ověřují token", () => {
  it("seznam se dá přečíst (pojistka testu)", () => {
    expect(matchers.length).toBeGreaterThanOrEqual(13)
  })

  it.each(matchers.filter((m) => !CREATES_ACCESS.has(m)))("%s používá dveřníka", (matcher) => {
    const file = routeFileOf(matcher)
    expect(fs.existsSync(file)).toBe(true)
    const source = fs.readFileSync(file, "utf8")
    expect(GUARDS.some((guard) => source.includes(guard))).toBe(true)
  })
})
