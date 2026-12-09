import "server-only"

import { cookies } from "next/headers"

/*
 * Předváděcí účet (jen NEXT_PUBLIC_DEMO=1).
 *
 * Ukázkový backend (storefront/demo) přihlášení nezná, takže přihlášený účet
 * se v ukázce předvádí přes cookie `fom_demo_ucet` = full (rodina Novákových)
 * | new (prázdný účet). Mimo ukázku se cookie ignoruje.
 */
export const DEMO_ENABLED = process.env.NEXT_PUBLIC_DEMO === "1"
export const DEMO_COOKIE = "fom_demo_ucet"

export async function getDemoMode(): Promise<"full" | "new" | null> {
  if (!DEMO_ENABLED) return null
  const v = (await cookies()).get(DEMO_COOKIE)?.value
  return v === "full" || v === "new" ? v : null
}
