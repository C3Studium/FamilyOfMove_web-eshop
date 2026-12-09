import { timingSafeEqual } from "node:crypto"

/**
 * Přístup k `POST /api/internal/pdf/render` — totéž tajemství jako e-mailové API
 * (`authorization: Bearer <SERVICE_PAIR_SECRET>`, jinak `REVALIDATE_SECRET`).
 *
 * Schválně ne `@lib/email/http`: ten táhne vykreslování e-mailů (`react-dom/server`,
 * `createContext`), které v route handleru (vrstva react-server) nejde — e-maily proto
 * běží ze samostatného balíku (`lib/email/runtime.ts`). Import z `http.ts` tady shodil
 * `next build` („You're importing a component that imports react-dom/server“; celý test 5. 12. 2026).
 */
export class PdfAuthError extends Error {
  readonly status = 401
  readonly type = "unauthorized"
  constructor(message: string) {
    super(message)
    this.name = "PdfAuthError"
  }
}

const serviceSecret = (env: NodeJS.ProcessEnv): string =>
  (env.SERVICE_PAIR_SECRET || env.REVALIDATE_SECRET || "").trim()

const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const assertPdfAuthorized = (authorization: string | undefined, env: NodeJS.ProcessEnv = process.env) => {
  const expected = serviceSecret(env)
  if (!expected) {
    throw new PdfAuthError("Storefront nemá nastavené SERVICE_PAIR_SECRET ani REVALIDATE_SECRET — interní API je zavřené.")
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? "")
  if (!match || !sameSecret(match[1].trim(), expected)) {
    throw new PdfAuthError("Chybí nebo nesedí tajemství (authorization: Bearer …).")
  }
}
