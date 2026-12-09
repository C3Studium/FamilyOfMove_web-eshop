import { emailRoute } from "@lib/email/runtime"

/**
 * `POST /api/internal/email/render` — vykreslení bez odeslání (náhledy
 * v administraci). Kontrakt a přístup: `src/lib/email/http.ts`.
 */
export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export const POST = emailRoute("render")
