"use client"

import { useAccount } from "../context"
import { DAYS_LONG, df, sameDay } from "../lib"
import type { Session } from "../types"
import { Pill, cx, kidVars, ui } from "../ui"
import s from "./trainings.module.scss"

/** Nejbližší tréninky s Omluvit / Vrátit / Zrušit náhradu. */
export default function SessionList({ sessions }: { sessions: Session[] }) {
  const { area: a, toast } = useAccount()
  const excuse = (x: Session) => {
    const k = a.kid(x.kid)
    a.toggleExcuse(x.id, x.kid)
    toast(
      x.excused ? "Omluva zrušena" : "Omluveno",
      x.excused ? `${k?.first} na trénink ${df(x.date)} přijde` : `${k?.first} · ${df(x.date)} — připsali jsme 1 náhradu`
    )
  }
  return (
    <ul className={s.up}>
      {sessions.map((x) => {
        const k = a.kid(x.kid)
        return (
          <li key={x.id} className={x.excused ? s.liX : undefined} style={kidVars(k)}>
            <span className={s.dt}>
              <b>{sameDay(x.date, a.today) ? "DNES" : df(x.date)}</b>
              {DAYS_LONG[x.date.getDay()]} · {x.from}
            </span>
            <i />
            <span className={s.tx}>
              <b>
                {k?.first} · {x.title}
                {x.makeup ? " · náhrada" : ""}
              </b>
              <small>
                {x.place}
                {x.to ? ` · ${x.from}–${x.to}` : ""}
              </small>
            </span>
            <span className={s.r}>
              {x.event ? (
                <Pill tone="y">Akce</Pill>
              ) : x.excused ? (
                <>
                  <Pill tone="n">Omluveno</Pill>
                  <button type="button" className={ui.lnk} onClick={() => excuse(x)}>
                    Vrátit
                  </button>
                </>
              ) : x.makeup ? (
                <button
                  type="button"
                  className={ui.lnk}
                  onClick={() => {
                    a.unbook(x.id.split("-")[0])
                    toast("Náhrada zrušena", "Kredit je zpátky")
                  }}
                >
                  Zrušit náhradu
                </button>
              ) : (
                <button type="button" className={cx(ui.btn, ui.btnSm)} onClick={() => excuse(x)}>
                  Omluvit
                </button>
              )}
            </span>
          </li>
        )
      })}
    </ul>
  )
}
