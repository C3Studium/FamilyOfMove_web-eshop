"use server"

/*
 * Akce účtu, které nejsou v `@lib/data/customer`:
 *  - odhlášení → obrazovka „Odhlášeno" (prototyp #odhlaseno) místo holého
 *    přihlášení; samotné odhlášení dělá `signout` z Medusy,
 *  - předváděcí účet (jen NEXT_PUBLIC_DEMO=1, viz demo-session.ts).
 */
import { cookies } from "next/headers"
import { redirect } from "next/navigation"

import { signout } from "@lib/data/customer"

import { DEMO_COOKIE, DEMO_ENABLED } from "./demo-session"

const BYE = "/account?v=odhlaseno"

/** `signout` končí přesměrováním na /account — tady ho stočíme na „Odhlášeno". */
export async function signoutToBye(countryCode: string) {
  try {
    await signout(countryCode)
  } catch (error) {
    // redirect() uvnitř signout = hotovo; jiná chyba se nese dál.
    const digest = (error as { digest?: unknown })?.digest
    if (!(typeof digest === "string" && digest.startsWith("NEXT_REDIRECT"))) throw error
  }
  redirect(BYE)
}

/** Ukázka: přihlásit jako rodina Novákových (full) nebo čerstvý účet (new). */
export async function startDemo(mode: "full" | "new") {
  if (!DEMO_ENABLED) return
  ;(await cookies()).set(DEMO_COOKIE, mode, { path: "/", httpOnly: true, sameSite: "lax", maxAge: 60 * 60 * 24 * 7 })
  redirect("/account")
}

/** Ukázka: odhlásit. */
export async function endDemo() {
  if (!DEMO_ENABLED) return
  ;(await cookies()).delete(DEMO_COOKIE)
  redirect(BYE)
}
