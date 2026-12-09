import Medusa from "@medusajs/js-sdk"

import { installShopServerFetch, shopServerHeaders } from "./shop-server"

// Defaults to standard port for Medusa server
let MEDUSA_BACKEND_URL = "http://localhost:9000"

// Prefer server-side URL, then public URL
if (process.env.MEDUSA_BACKEND_URL) {
  MEDUSA_BACKEND_URL = process.env.MEDUSA_BACKEND_URL
} else if (process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL) {
  MEDUSA_BACKEND_URL = process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL
}

// Normalize (no trailing slash)
MEDUSA_BACKEND_URL = MEDUSA_BACKEND_URL.replace(/\/$/, "")

/**
 * Where the backend lives — exported because the admin bar links back into
 * the Medusa dashboard, which is served from that same origin.
 */
export const backendUrl = MEDUSA_BACKEND_URL

/**
 * Adresa backendu pro PROHLÍŽEČ (30. 11. 2026). `backendUrl` může na serveru
 * vést do soukromé sítě Railway (`MEDUSA_INTERNAL_URL`), kam se zvenčí nikdo
 * nedostane — odkaz nebo přesměrování pro člověka musí jít sem.
 */
export const publicBackendUrl = (
  process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL ||
  process.env.BACKEND_PUBLIC_URL ||
  MEDUSA_BACKEND_URL
).replace(/\/$/, "")

export const sdk = new Medusa({
  baseUrl: MEDUSA_BACKEND_URL,
  debug: process.env.NODE_ENV === "development",
  publishableKey: process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY,
  // Jen na serveru: v prohlížeči tajemství není (bez NEXT_PUBLIC) → prázdné.
  globalHeaders: shopServerHeaders(),
})

/*
 * Hlavička x-shop-server i pro vlastní fetch na backend (právní údaje, texty,
 * sitemap…) — i při `next build`, kde instrumentation neběží a stránky se
 * předvykreslují. Bez toho by se do statických stránek dostaly zálohy z kódu.
 */
if (typeof window === "undefined") installShopServerFetch()
