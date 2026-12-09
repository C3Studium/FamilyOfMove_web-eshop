import { emailRoute } from "@lib/email/runtime"

/**
 * `POST /api/internal/email/send` — odeslání e-mailu pro backend (Medusa,
 * Rust). Kontrakt a přístup: `src/lib/email/http.ts`.
 */
export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export const POST = emailRoute("send")
