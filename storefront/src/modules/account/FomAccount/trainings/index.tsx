"use client"

/*
 * Tréninky — /account/treninky: týden (klik = omluvit), 3 týdny dopředu,
 * náhrady, docházka, kdy netrénujeme. UKÁZKOVÁ DATA (demoData).
 */
import { useState } from "react"

import { useAccount } from "../context"
import { DAYS, accusative, addDays, dayOff, df, sameDay, startOfWeek } from "../lib"
import { Empty, Hl, PageHead, Pill, SectionHead, cx, kidVars, ui } from "../ui"
import SessionList from "./SessionList"
import s from "./trainings.module.scss"

export default function Trainings() {
  const p = useAccount()
  const a = p.area
  const marker = (
    <>
      kdo, kdy a <Hl>kde</Hl>
    </>
  )
  if (!a.kids.some((k) => k.slots.length))
    return (
      <>
        <PageHead title="TRÉNINKY" marker={marker} />
        <Empty seed={771} kicker="Rozvrh je prázdný" text="Jakmile trenér zařadí dítě do skupiny, objeví se tu tréninky.">
          {!a.kids.length && (
            <button type="button" className={cx(ui.btn, ui.btnK)} onClick={() => p.openKid()}>
              Přidat dítě
            </button>
          )}
          <a className={ui.lnk} href={p.links.groups}>
            Najít kroužek
          </a>
        </Empty>
      </>
    )
  const credits = a.kids.filter((k) => a.credits[k.id])
  return (
    <>
      <PageHead
        title="TRÉNINKY"
        marker={marker}
        actions={
          credits.length
            ? credits.map((k) => (
                <span key={k.id} className={s.credit}>
                  <b>{a.credits[k.id]}</b>
                  {k.first} · {a.credits[k.id] === 1 ? "náhrada" : "náhrady"}
                </span>
              ))
            : undefined
        }
      />
      <WeekCalendar />
      <section className={cx(ui.blk, ui.two)}>
        <div>
          <SectionHead n={1} title="Nejbližší tréninky" note="3 týdny dopředu" />
          <SessionList sessions={a.sessions(a.today, addDays(a.today, 21)).slice(0, 8)} />
        </div>
        <div>
          <SectionHead n={2} title="Náhrady" />
          <p className={ui.sub}>
            <b>Volná místa.</b> Náhradu zapíšeš na trénink, kam se dítě věkem hodí.
          </p>
          <div className={s.bkl}>
            {a.data.makeups
              .filter((m) => m.date >= a.today)
              .map((m) => {
                const who = a.booked[m.id]
                const wk = who ? a.kid(who) : undefined
                return (
                  <div key={m.id} className={cx(s.bk, who && s.bkOn)}>
                    <b>
                      {DAYS[m.date.getDay()]} {df(m.date)} · {m.from}
                    </b>
                    <span>{m.title}</span>
                    <small>
                      {m.place} · volno {m.free - (who ? 1 : 0)}
                    </small>
                    <div>
                      {wk ? (
                        <button
                          type="button"
                          className={cx(ui.btn, ui.btnSm, ui.btnK)}
                          onClick={() => {
                            a.unbook(m.id)
                            p.toast("Náhrada zrušena", "Kredit je zpátky")
                          }}
                        >
                          {wk.first} zapsán(a) ✓
                        </button>
                      ) : (
                        m.forKids.map((id) => {
                          const k = a.kid(id)
                          return (
                            k && (
                              <button
                                key={id}
                                type="button"
                                className={cx(ui.btn, ui.btnSm)}
                                disabled={!a.credits[id]}
                                onClick={() => {
                                  a.book(m.id, id)
                                  p.toast("Náhrada zapsaná", `${k.first} · ${m.title}`)
                                }}
                              >
                                Zapsat {accusative(k.first)}
                              </button>
                            )
                          )
                        })
                      )}
                    </div>
                  </div>
                )
              })}
          </div>
        </div>
      </section>
      <section className={ui.blk}>
        <SectionHead n={3} title="Docházka" note="Sezóna 2026/27" />
        <div className={s.att}>
          {a.kids
            .filter((k) => k.attendance?.length)
            .map((k) => {
              const at = k.attendance ?? []
              const y = at.filter((v) => v === 1).length
              return (
                <div key={k.id} className={s.atc} style={kidVars(k)}>
                  <header>
                    <b>{k.first}</b>
                    <Pill>{k.group}</Pill>
                  </header>
                  <div className={s.pct}>
                    {Math.round((y / at.length) * 100)} %
                    <small>
                      {y} z {at.length} tréninků
                    </small>
                  </div>
                  <div className={s.dots}>
                    {at.map((v, i) =>
                      v === 1 ? (
                        <i key={i}>✓</i>
                      ) : v === "o" ? (
                        <i key={i} className={s.o} title="omluveno">
                          o
                        </i>
                      ) : (
                        <i key={i} className={s.n} title="chyběl(a)">
                          –
                        </i>
                      )
                    )}
                  </div>
                  <p>✓ byl(a) · o omluveno · – chyběl(a) bez omluvy</p>
                </div>
              )
            })}
        </div>
      </section>
      {a.data.daysOff.length ? (
        <section className={ui.blk}>
          <SectionHead n={4} title="Kdy netrénujeme" />
          <dl className={ui.dlist}>
            {a.data.daysOff.map((o) => (
              <div key={o.label}>
                <dt>{+o.from === +o.to ? df(o.from, true) : `${df(o.from)} – ${df(o.to, true)}`}</dt>
                <dd>{o.label}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
    </>
  )
}

/** Týden Po–Ne s ← / → a „tento týden". Klik na budoucí trénink ho omluví (nebo omluvu vrátí). */
function WeekCalendar() {
  const p = useAccount()
  const a = p.area
  const [wk, setWk] = useState(0)
  const from = addDays(startOfWeek(a.today), wk * 7)
  const to = addDays(from, 6)
  const list = a.sessions(from, to)
  return (
    <section className={ui.blk}>
      <div className={s.bar}>
        <button type="button" className={s.nv} onClick={() => setWk(wk - 1)} aria-label="Předchozí týden">
          ←
        </button>
        <b aria-live="polite">
          {df(from)} – {df(to, true)}
        </b>
        <button type="button" className={s.nv} onClick={() => setWk(wk + 1)} aria-label="Další týden">
          →
        </button>
        {wk !== 0 && (
          <button type="button" className={ui.lnk} onClick={() => setWk(0)}>
            Tento týden
          </button>
        )}
        <span className={s.leg}>
          {a.kids
            .filter((k) => k.slots.length)
            .map((k) => (
              <span key={k.id} style={kidVars(k)}>
                <i />
                {k.first}
              </span>
            ))}
          <span style={{ ["--kc" as string]: "var(--fom-acid)" }}>
            <i />
            Akce
          </span>
        </span>
      </div>
      <div className={s.wk}>
        {[0, 1, 2, 3, 4, 5, 6].map((i) => {
          const d = addDays(from, i)
          const off = dayOff(d, a.data.daysOff)
          const today = sameDay(d, a.today)
          const past = d < a.today && !today
          const day = list.filter((x) => sameDay(x.date, d))
          return (
            <div key={i} className={cx(today && s.td, past && s.past, off && s.off)} data-empty={!day.length && !off ? "" : undefined}>
              <span className={s.dh}>
                {DAYS[d.getDay()]}
                <b>{d.getDate()}.</b>
              </span>
              {off && <em>{off.label}</em>}
              {day.map((x) => {
                const k = a.kid(x.kid)
                const can = !past && !x.event && !x.makeup
                return (
                  <button
                    key={x.id}
                    type="button"
                    disabled={!can}
                    className={cx(s.ses, x.excused && s.sesX, x.event && s.sesEv, x.makeup && s.sesBk)}
                    style={kidVars(k)}
                    title={can ? (x.excused ? "Vrátit omluvu" : "Omluvit") : undefined}
                    onClick={() => {
                      a.toggleExcuse(x.id, x.kid)
                      p.toast(x.excused ? "Omluva zrušena" : "Omluveno", `${k?.first} · ${df(x.date)}`)
                    }}
                  >
                    <b>
                      {x.from}
                      {x.to ? "–" + x.to : ""}
                    </b>
                    <span>
                      {k?.first}
                      {x.excused ? " · omluveno" : ""}
                    </span>
                    <small>{x.event ? x.title : x.place.split(",")[0]}</small>
                  </button>
                )
              })}
            </div>
          )
        })}
      </div>
      <p className={ui.help}>
        Klikni na trénink a omluv ho. Za omluvu do 2 hodin před začátkem dostaneš <b>náhradu</b>, kterou využiješ na jiném tréninku.
      </p>
    </section>
  )
}
