/**
 * Server webu ↔ backend (S2, 2. 12. 2026).
 *
 * Backend se zapnutým `STORE_API_PRIVATE=1` pustí na /store a přihlášení
 * zákazníka jen požadavky s hlavičkou `x-shop-server` a společným tajemstvím
 * (`SERVICE_PAIR_SECRET`, jinak `REVALIDATE_SECRET`). Ji přidává jen server
 * webu — do prohlížeče tajemství nikdy nejde (nemá předponu NEXT_PUBLIC).
 *
 * - `installShopServerFetch()` (instrumentation) ji přidá ke každému fetch na
 *   adresu backendu, ať ho volá SDK, nebo vlastní kód;
 * - pět věcí, které dřív volal přímo prohlížeč, jde přes `/api/obchod/…`
 *   (`isProxiedStorePath` = jejich jediný povolený seznam).
 */
export const SHOP_SERVER_HEADER = "x-shop-server"

const shopServerSecret = (env: NodeJS.ProcessEnv) =>
  (env.SERVICE_PAIR_SECRET || env.REVALIDATE_SECRET || "").trim()

const originOf = (value: string | undefined) => {
  if (!value?.trim()) return null
  try {
    return new URL(value.trim()).origin
  } catch {
    return null
  }
}

const backendOrigins = (env: NodeJS.ProcessEnv) =>
  new Set(
    [env.MEDUSA_INTERNAL_URL, env.MEDUSA_BACKEND_URL, env.NEXT_PUBLIC_MEDUSA_BACKEND_URL, env.BACKEND_PUBLIC_URL]
      .map(originOf)
      .filter((origin): origin is string => !!origin)
  )

/** Hlavičky pro požadavek ze serveru webu na backend (SDK, middleware). */
export const shopServerHeaders = (env: NodeJS.ProcessEnv = process.env): Record<string, string> => {
  const secret = shopServerSecret(env)
  return secret ? { [SHOP_SERVER_HEADER]: secret } : {}
}

/** `init` pro fetch s hlavičkou serveru webu — jen když adresa míří na náš backend. */
export const withShopServerHeader = (
  url: string,
  init: RequestInit | undefined,
  env: NodeJS.ProcessEnv = process.env
): RequestInit | undefined => {
  const secret = shopServerSecret(env)
  if (!secret) return init
  const origin = originOf(url)
  if (!origin || !backendOrigins(env).has(origin)) return init
  const headers = new Headers(init?.headers)
  headers.set(SHOP_SERVER_HEADER, secret)
  return { ...init, headers }
}

/**
 * `fetch` ze serveru webu na backend — s hlavičkou, když adresa míří na náš
 * backend. Výslovně tam, kde se volá i při `next build` (právní údaje, texty,
 * sitemap): instrumentation při buildu neběží, a bez hlavičky by se do
 * statických stránek dostaly zálohy z kódu.
 */
export const shopFetch = (url: string | URL, init?: RequestInit) =>
  fetch(url, withShopServerHeader(url.toString(), init))

const INSTALLED = Symbol.for("eshop.shopServerFetch")

/** Jednou při startu serveru (instrumentation `register`, Node i Edge). */
export const installShopServerFetch = () => {
  const g = globalThis as typeof globalThis & { [INSTALLED]?: boolean }
  if (g[INSTALLED] || typeof g.fetch !== "function") return
  const original = g.fetch.bind(g)
  g.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (input instanceof Request) {
      const patched = withShopServerHeader(input.url, { headers: input.headers })
      return original(patched ? new Request(input, { headers: patched.headers }) : input, init)
    }
    const url = typeof input === "string" ? input : input.toString()
    return original(input, withShopServerHeader(url, init))
  }) as typeof fetch
  g[INSTALLED] = true
}

/** Co smí prohlížeč přes `/api/obchod/…` — nic jiného web nepřepošle. */
const PROXIED: Array<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^store\/withdrawals$/ },
  { method: "POST", path: /^store\/contact$/ },
  { method: "POST", path: /^store\/reviews\/[A-Za-z0-9_-]+\/report$/ },
  { method: "POST", path: /^store\/consent-log$/ },
  { method: "GET", path: /^store\/navod\/klipy$/ },
]

export const isProxiedStorePath = (method: string, segments: string[]) => {
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return false
  const path = segments.join("/")
  return PROXIED.some((rule) => rule.method === method.toUpperCase() && rule.path.test(path))
}
