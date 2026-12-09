import type { Metadata } from "next"

import { getActivitiesOffer } from "@lib/data/activities"
import { TrialForm } from "@modules/activities/Forms"
import s from "@modules/activities/forms.module.scss"

export const metadata: Metadata = { title: "Zkušební trénink zdarma", description: "Přijď si parkour vyzkoušet — první trénink je zdarma." }
export const dynamic = "force-dynamic"

export default async function TrialPage({ searchParams }: { searchParams: Promise<{ skupina?: string }> }) {
  const [{ skupina }, r] = await Promise.all([searchParams, getActivitiesOffer()])
  const groups = ((r.ok ? (r.data as { krouzky?: { groups: { id: string; name: string; time: string; place: string }[] } }).krouzky?.groups : null) ?? []).map(
    (g) => ({ id: g.id, name: g.name, time: g.time, place: g.place })
  )
  return (
    <div className={s.page} data-fom-page="zkusebni-trenink">
      <header className={s.head}>
        <p className={s.kicker}>Parkourový kroužek</p>
        <h1>První trénink zdarma</h1>
        <p className={s.lead}>Vyber skupinu a den, kdy přijdeš. Stačí sportovní oblečení, pevné boty a pití. Přihlášku na celé pololetí vyplníš až potom, když se ti u nás líbí.</p>
      </header>
      {groups.length ? <TrialForm groups={groups} preselect={skupina} /> : <p className={s.lead}>Kroužky teď nejsou otevřené.</p>}
    </div>
  )
}
