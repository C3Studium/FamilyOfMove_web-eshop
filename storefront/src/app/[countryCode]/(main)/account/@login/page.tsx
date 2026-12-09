import { Metadata } from "next"

import { getPageCopy } from "@lib/data/site-copy"
import FomAuth from "@modules/account/FomAccount/auth"
import { DEMO_ENABLED } from "@modules/account/FomAccount/demo-session"
import type { AuthView } from "@modules/account/FomAccount/types"

export const metadata: Metadata = {
  title: "Přihlášení",
  description: "Přihlaste se ke svému účtu Family of Move.",
}

const VIEWS: AuthView[] = ["prihlaseni", "registrace", "heslo", "odhlaseno"]

type LoginPageProps = {
  params: Promise<{ countryCode: string }>
  searchParams: Promise<{ redirectTo?: string | string[]; v?: string | string[] }>
}

export default async function Login({ params, searchParams }: LoginPageProps) {
  const [{ countryCode }, query] = await Promise.all([params, searchParams])
  /* Zpátky jen do košíku nebo pokladny (15. 11. 2026: „Máte u nás účet?"
     v pokladně) — pevný výčet, ne libovolná adresa. */
  const redirectTo =
    query.redirectTo === "/cart" || query.redirectTo === "/checkout"
      ? `/${countryCode}${query.redirectTo}`
      : undefined
  const v = typeof query.v === "string" ? query.v : ""
  const view: AuthView = (VIEWS as string[]).includes(v) ? (v as AuthView) : "prihlaseni"

  const ucet = await getPageCopy("ucet")
  return <FomAuth view={view} redirectTo={redirectTo} demo={DEMO_ENABLED} copy={ucet["ucet.formular"]} />
}
