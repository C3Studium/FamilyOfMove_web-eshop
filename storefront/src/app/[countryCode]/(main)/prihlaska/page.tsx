import type { Metadata } from "next"

import { getActivitiesOffer } from "@lib/data/activities"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { Arrow } from "@modules/account/FomAccount/ui"
import ui from "@modules/account/FomAccount/ui.module.scss"
import s from "@modules/activities/forms.module.scss"

export const metadata: Metadata = { title: "Přihláška — kroužky a tábory", description: "Přihlášky na parkourový kroužek a tábory Family of move." }
export const dynamic = "force-dynamic"

type G = { id: string; name: string; time: string; place: string; price: string; free: number | null; days: number[] }
type T = { id: string; name: string; from: string; to: string; kind: string; place: string; price: string; free: number; state: string }
const DAY = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"]
const d = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString("cs-CZ", { day: "numeric", month: "numeric" })

/** Přehled všeho, na co se dá přihlásit (živě z backendu). */
export default async function SignupIndex() {
  const r = await getActivitiesOffer()
  const offer = (r.ok ? r.data : {}) as { krouzky?: { groups: G[] }; tabory?: { terms: T[] } }
  const groups = offer.krouzky?.groups ?? []
  const terms = (offer.tabory?.terms ?? []).filter((t) => t.state !== "closed")
  return (
    <div className={s.page} data-fom-page="prihlaska">
      <header className={s.head}>
        <p className={s.kicker}>Family of move</p>
        <h1>Přihláška</h1>
        <p className={s.lead}>Vyber kroužek nebo tábor. Přihlášku podáváš ze svého účtu — děti, platby a doklady pak najdeš na jednom místě.</p>
      </header>
      <div className={s.box}>
        <h3 className={s.kicker}>Kroužky</h3>
        <ul className={s.list}>
          {groups.map((g) => (
            <li key={g.id}>
              <span>
                <b>{g.name}</b>
                <small>
                  {g.days.map((x) => DAY[x]).join(" · ")} {g.time} · {g.place} · {g.price}
                </small>
              </span>
              <span>
                <LocalizedClientLink href={`/zkusebni-trenink?skupina=${g.id}`} className={ui.lnk}>
                  Zkusit zdarma
                </LocalizedClientLink>{" "}
                <LocalizedClientLink href={`/prihlaska/${g.id}`} className={`${ui.btn} ${ui.btnK}`}>
                  {g.free === 0 ? "Náhradník" : "Přihlásit"}
                  <Arrow />
                </LocalizedClientLink>
              </span>
            </li>
          ))}
          {!groups.length && <li>Kroužky teď nejsou otevřené.</li>}
        </ul>
        <h3 className={s.kicker} style={{ marginTop: 28 }}>
          Tábory
        </h3>
        <ul className={s.list}>
          {terms.map((t) => (
            <li key={t.id}>
              <span>
                <b>{t.name}</b>
                <small>
                  {d(t.from)}–{d(t.to)} · {t.kind} · {t.place} · {t.price}
                  {t.state === "prereg" ? " · předregistrace" : ""}
                </small>
              </span>
              <LocalizedClientLink href={`/prihlaska/${t.id}`} className={`${ui.btn} ${ui.btnK}`}>
                {t.free === 0 ? "Náhradník" : t.state === "prereg" ? "Předregistrovat" : "Přihlásit"}
                <Arrow />
              </LocalizedClientLink>
            </li>
          ))}
          {!terms.length && <li>Tábory teď nejsou vypsané.</li>}
        </ul>
      </div>
    </div>
  )
}
