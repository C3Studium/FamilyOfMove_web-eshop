"use client"

import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { ROUTES } from "../context"
import { DAYS, ageOf, df, years } from "../lib"
import type { Kid } from "../types"
import { KidFace, Pill, kidVars } from "../ui"
import type { AccountArea } from "../useArea"
import s from "./kids.module.scss"

/** Karta dítěte → /account/deti/{id}: obličej, věk, skupina, kdy, zaplaceno do. */
export default function KidCard({ kid: k, area: a }: { kid: Kid; area: AccountArea }) {
  const till = a.paidTill(k)
  const age = ageOf(k.born, a.today)
  return (
    <LocalizedClientLink className={s.kc} href={`${ROUTES.deti}/${k.id}`} style={kidVars(k)}>
      <KidFace kid={k} />
      <div>
        <h3>
          {k.first}
          <span className={s.age}>
            {age} {years(age)}
          </span>
        </h3>
        <dl>
          <dt>Skupina</dt>
          <dd>{k.group || "—"}</dd>
          <dt>Kdy</dt>
          <dd>{k.slots.map((x) => `${DAYS[x.d]} ${x.from}`).join(" · ") || "—"}</dd>
          <dt>Zaplaceno do</dt>
          <dd>{till ? df(till, true) : "—"}</dd>
        </dl>
        {till ? till >= a.today ? <Pill>Zaplaceno</Pill> : <Pill tone="b">Nezaplaceno</Pill> : <Pill tone="w">Čeká na zařazení</Pill>}
      </div>
    </LocalizedClientLink>
  )
}

export function AddKidTile({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className={s.add} onClick={onClick}>
      <b>+</b>
      <span>Přidat dítě</span>
    </button>
  )
}
