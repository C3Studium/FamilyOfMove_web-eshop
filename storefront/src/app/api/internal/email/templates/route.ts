import { emailRoute } from "@lib/email/runtime"

/**
 * `GET /api/internal/email/templates` — šablony s výchozím zněním
 * (administrace → Emaily). Přístup: `src/lib/email/http.ts`.
 */
export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export const GET = emailRoute("templates")
