import type { Metadata } from "next"

import { InquiryForm } from "@modules/activities/Forms"
import s from "@modules/activities/forms.module.scss"

export const metadata: Metadata = { title: "Poptávka workshopu", description: "Čtyřhodinový parkourový workshop pro školu, spolek, partu nebo tým." }

export default async function InquiryPage({ searchParams }: { searchParams: Promise<{ co?: string; typ?: string }> }) {
  const { co, typ } = await searchParams
  const kind = typ === "camp" || typ === "club" || typ === "other" ? typ : "workshop"
  return (
    <div className={s.page} data-fom-page="poptavka">
      <header className={s.head}>
        <p className={s.kicker}>Workshopy a akce</p>
        <h1>Poptávka</h1>
        <p className={s.lead}>Workshop je čtyřhodinový parkourový trénink — rolly, dopady, flow a na konci akrobacie. Pro školu, spolek, partu nebo tým. Napiš, co si představuješ, a ozveme se.</p>
      </header>
      <InquiryForm subject={co} kind={kind} />
    </div>
  )
}
