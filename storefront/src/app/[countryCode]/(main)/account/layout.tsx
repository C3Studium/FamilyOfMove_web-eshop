import { Toaster } from "@medusajs/ui"

import { getActivitiesAccount } from "@lib/data/activities"
import { getAccountSession, loadOrders } from "@modules/account/FomAccount/data"
import { DEMO_ENABLED } from "@modules/account/FomAccount/demo-session"
import Shell from "@modules/account/FomAccount/Shell"
import StreetScene from "@modules/street-scene"
import { SCENE_WORDS } from "@modules/street-scene/words"

/**
 * Můj účet (prototyp fom-account). Kdo je přihlášený rozhoduje tady:
 *  - nikdo → slot `@login` (přihlášení, registrace, heslo, odhlášeno),
 *  - zákazník Medusy bez potvrzeného e-mailu → slot `@verifyEmail`,
 *  - jinak → `Shell` (levý sloupec + sekce) a v něm slot `@dashboard`.
 *
 * Předváděcí účet (NEXT_PUBLIC_DEMO=1, cookie `fom_demo_ucet`) jde rovnou
 * do Shellu — ukázkový backend přihlášení nezná. Viz FomAccount/data.ts.
 */
export default async function AccountPageLayout({
  dashboard,
  login,
  verifyEmail,
  params,
}: {
  dashboard: React.ReactNode
  login: React.ReactNode
  verifyEmail: React.ReactNode
  params: Promise<{ countryCode: string }>
}) {
  const [{ countryCode }, session] = await Promise.all([params, getAccountSession()])

  // V tmavém vzhledu tlumenější scéna (klient 4. 12. 2026) — účet je hlavně čtení.
  const scene = <StreetScene words={SCENE_WORDS.ucet} opacity={{ light: 0.295, dark: 0.17 }} />
  if (session.kind === "none")
    return (
      <>
        {scene}
        {login}
      </>
    )
  if (session.kind === "customer" && !session.verified)
    return (
      <>
        {scene}
        {verifyEmail}
      </>
    )

  const [ordersRaw, act] = await Promise.all([
    loadOrders(session, 20),
    session.kind === "customer" ? getActivitiesAccount() : Promise.resolve(null),
  ])
  const orders = ordersRaw ?? []
  const onTheWay = orders.filter((o) => o.status === "new" || o.status === "ship").length

  return (
    <>
    {scene}
    <Shell user={session.user} demo={session.kind === "demo" || DEMO_ENABLED} ordersOnTheWay={onTheWay} countryCode={countryCode} activities={act && act.ok ? act.data : null}>
      {dashboard}
      <Toaster />
    </Shell>
    </>
  )
}
