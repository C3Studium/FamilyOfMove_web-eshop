import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { getActivitiesAccount, getActivityOffer } from "@lib/data/activities"
import { getAccountSession } from "@modules/account/FomAccount/data"
import { SignupForm, type CampOffer, type GroupOffer } from "@modules/activities/Forms"
import s from "@modules/activities/forms.module.scss"

export const metadata: Metadata = { title: "Přihláška", description: "Přihláška na kroužek nebo tábor Family of move." }
export const dynamic = "force-dynamic"

const DAY = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"]
const d = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString("cs-CZ", { day: "numeric", month: "numeric", year: "numeric" })

export default async function SignupPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const [offer, session] = await Promise.all([getActivityOffer(id), getAccountSession()])
  if (!offer.ok) notFound()
  const camp = id.startsWith("acamp_")
  const account = session.kind === "customer" ? await getActivitiesAccount() : null
  const kids = account?.ok ? account.data.dataset.kids : null
  const insurers = account?.ok ? account.data.dataset.insurers : []
  const user = session.kind === "customer" ? session.user : null
  const parent = { name: user ? `${user.first} ${user.last}`.trim() : "", email: user?.email ?? "", phone: user?.phone ?? "" }

  if (camp) {
    const c = offer.data as unknown as CampOffer
    return (
      <div className={s.page} data-fom-page="prihlaska">
        <header className={s.head}>
          <p className={s.kicker}>{c.state === "prereg" ? "Předregistrace · tábor" : "Přihláška · tábor"}</p>
          <h1>{c.name}</h1>
          <p className={s.lead}>{c.includes}</p>
          <p className={s.facts}>
            <span>
              <b>Kdy</b> {d(c.from)} – {d(c.to)}
              {c.daily_time ? ` · ${c.daily_time}` : ""}
            </span>
            <span>
              <b>Kde</b> {c.address || c.place}
            </span>
            {c.age && (
              <span>
                <b>Věk</b> {c.age}
              </span>
            )}
            <span>
              <b>Volná místa</b> {c.free}
            </span>
          </p>
          {(c.info_sections ?? []).map((x) => (
            <p key={x.title} className={s.lead} style={{ marginTop: 10 }}>
              <b>{x.title}:</b> {x.text}
            </p>
          ))}
        </header>
        <SignupForm kind="camp" camp={c} kids={kids} parent={parent} insurers={insurers} termsHref="/smluvni-podminky" />
      </div>
    )
  }

  const g = offer.data as unknown as GroupOffer & { days: number[]; time: string; description?: string; venue?: string }
  return (
    <div className={s.page} data-fom-page="prihlaska">
      <header className={s.head}>
        <p className={s.kicker}>Přihláška · {g.club}</p>
        <h1>{g.name}</h1>
        {g.description && <p className={s.lead}>{g.description}</p>}
        <p className={s.facts}>
          <span>
            <b>Kdy</b> {g.slots.map((x) => `${DAY[x.day]} ${x.from}–${x.to}`).join(" · ")}
          </span>
          <span>
            <b>Kde</b> {g.venue || g.place}
          </span>
          {g.age && (
            <span>
              <b>Věk</b> {g.age}
            </span>
          )}
          {g.coach && (
            <span>
              <b>Trenér</b> {g.coach}
            </span>
          )}
        </p>
      </header>
      <SignupForm kind="club" group={g} kids={kids} parent={parent} insurers={insurers} termsHref="/smluvni-podminky" />
    </div>
  )
}
