"use client"

/*
 * Děti — /account/deti (všechny) a /account/deti/{id} (jedno dítě:
 * kroužek a trenér, zdraví a kontakty, souhlasy). UKÁZKOVÁ DATA (demoData).
 */
import { cancelRegistration } from "@lib/data/activities"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { ROUTES, useAccount } from "../context"
import { DAYS_LONG, ageOf, df, years } from "../lib"
import type { Consents, Kid } from "../types"
import { Arrow, Empty, Hl, KidFace, PageHead, SectionHead, Switch, cx, kidVars, ui } from "../ui"
import KidCard, { AddKidTile } from "./KidCard"
import s from "./kids.module.scss"

export default function Kids({ id }: { id?: string }) {
  const p = useAccount()
  const a = p.area
  const k = id ? a.kid(id) : undefined

  if (id && a.hydrated && !k) {
    return (
      <>
        <PageHead title="DĚTI" />
        <Empty seed={762} kicker="Nenašli jsme" text="Tohle dítě v účtu není.">
          <LocalizedClientLink className={ui.lnk} href={ROUTES.deti}>
            Všechny děti
          </LocalizedClientLink>
        </Empty>
      </>
    )
  }
  if (k) {
    return (
      <>
        <PageHead title="DĚTI" />
        <KidDetail kid={k} />
      </>
    )
  }
  return (
    <>
      <PageHead
        title="DĚTI"
        marker={
          <>
            každé má <Hl>svoje</Hl>
          </>
        }
        actions={
          <button type="button" className={cx(ui.btn, ui.btnK)} onClick={() => p.openKid()}>
            Přidat dítě
            <Arrow />
          </button>
        }
      />
      {a.kids.length ? (
        <section className={ui.blk}>
          <div className={s.kids}>
            {a.kids.map((x) => (
              <KidCard key={x.id} kid={x} area={a} />
            ))}
            <AddKidTile onClick={() => p.openKid()} />
          </div>
        </section>
      ) : (
        <Empty seed={761} kicker="Zatím nikdo" text="Přidej první dítě — stačí jméno, datum narození a pojišťovna.">
          <button type="button" className={cx(ui.cta, ui.ctaK)} onClick={() => p.openKid()}>
            Přidat dítě
            <Arrow />
          </button>
        </Empty>
      )}
    </>
  )
}

const CONSENTS: [keyof Consents, string, string][] = [
  ["photo", "Focení a video z tréninků", "Na náš web a sociální sítě, bez jmen."],
  ["alone", "Odchod z tréninku sám", "Jinak počká na někoho z kontaktů."],
  ["share", "Potvrzení pro pojišťovnu", "Smíme vystavit potvrzení o úhradě."],
]

function KidDetail({ kid: k }: { kid: Kid }) {
  const p = useAccount()
  const a = p.area
  const ins = k.insurer ? a.insurer(k.insurer) : undefined
  const till = a.paidTill(k)
  const age = ageOf(k.born, a.today)
  return (
    <>
      <div className={s.tabs}>
        {a.kids.map((x) => (
          <LocalizedClientLink key={x.id} href={`${ROUTES.deti}/${x.id}`} aria-current={x.id === k.id ? "page" : undefined} style={kidVars(x)}>
            <i>{x.first[0]}</i>
            {x.first}
          </LocalizedClientLink>
        ))}
        <button type="button" onClick={() => p.openKid()}>
          + Přidat
        </button>
      </div>
      <div className={s.big}>
        <KidFace kid={k} size={120} />
        <div>
          <h2>
            {k.first} {k.last}
          </h2>
          <p className={cx(ui.mkr, s.mk)}>
            {age} {years(age)} · {k.level ?? "nový člen"}
          </p>
          <p>
            Datum narození {df(k.born, true)} · členem od {k.since ?? "teď"}
          </p>
        </div>
      </div>
      <section className={s.det}>
        <div>
          <SectionHead
            n={1}
            title="Kroužek"
            end={
              <LocalizedClientLink className={ui.lnk} href={ROUTES.treninky}>
                Rozvrh
              </LocalizedClientLink>
            }
          />
          <dl className={ui.dlist}>
            <div>
              <dt>Skupina</dt>
              <dd>{k.group || `Čeká na zařazení${k.wantedGroup ? ` · ${k.wantedGroup}` : ""}`}</dd>
            </div>
            <div>
              <dt>Kdy</dt>
              <dd>
                {k.slots.length
                  ? k.slots.map((x) => (
                      <span key={x.d}>
                        {DAYS_LONG[x.d]} {x.from}–{x.to}
                        <br />
                      </span>
                    ))
                  : "—"}
              </dd>
            </div>
            <div>
              <dt>Kde</dt>
              <dd>{k.place ?? "—"}</dd>
            </div>
            <div>
              <dt>Trenér</dt>
              <dd>
                {k.coach ?? "—"}
                {k.coachTel && <small>{k.coachTel}</small>}
              </dd>
              {k.coachTel && (
                <a className={ui.lnk} href={`tel:${k.coachTel.replace(/\s/g, "")}`}>
                  Zavolat
                </a>
              )}
            </div>
            <div>
              <dt>Zaplaceno do</dt>
              <dd>
                {till ? (
                  <>
                    {df(till, true)} <small>{k.plan}</small>
                  </>
                ) : (
                  "—"
                )}
              </dd>
              {till && (
                <LocalizedClientLink className={ui.lnk} href={ROUTES.platby}>
                  Platby
                </LocalizedClientLink>
              )}
            </div>
          </dl>
        </div>
        <div>
          <SectionHead
            n={2}
            title="Zdraví a kontakty"
            end={
              <button type="button" className={ui.lnk} onClick={() => p.openKid(k.id)}>
                Upravit
              </button>
            }
          />
          <dl className={ui.dlist}>
            <div>
              <dt>Pojišťovna</dt>
              <dd>
                {ins ? (
                  <>
                    {ins.code} · {ins.short}
                    <small>{ins.name}</small>
                  </>
                ) : (
                  "—"
                )}
              </dd>
              {ins && (
                <LocalizedClientLink className={ui.lnk} href={ROUTES.pojistovny}>
                  Příspěvek
                </LocalizedClientLink>
              )}
            </div>
            <div>
              <dt>Číslo pojištěnce</dt>
              <dd>{k.insuredNo ?? "—"}</dd>
            </div>
            <div>
              <dt>Zdravotní info</dt>
              <dd>
                {k.health || "—"}
                <small>Vidí jen trenér skupiny.</small>
              </dd>
            </div>
            <div>
              <dt>V nouzi volat</dt>
              <dd>
                {k.contacts.length
                  ? k.contacts.map((c) => (
                      <span key={c.tel + c.name} className={s.contact}>
                        {c.name} <small>({c.rel})</small>
                        <small style={{ display: "block" }}>{c.tel}</small>
                      </span>
                    ))
                  : "—"}
              </dd>
            </div>
          </dl>
        </div>
        <div className={s.full}>
          <SectionHead n={3} title="Souhlasy" note="Měníš je kdykoli, platí od dalšího tréninku." />
          <div className={s.ok}>
            {CONSENTS.map(([key, t, d]) => (
              <Switch
                key={key}
                title={t}
                desc={d}
                checked={k.consents[key]}
                onChange={(v) => {
                  a.setConsent(k.id, key, v)
                  p.toast("Souhlas upraven", v ? "Zapnuto" : "Vypnuto")
                }}
              />
            ))}
          </div>
        </div>
        <div className={s.acts}>
          <button type="button" className={ui.btn} onClick={() => p.openKid(k.id)}>
            Upravit údaje
          </button>
          <LocalizedClientLink className={ui.btn} href={ROUTES.pojistovny}>
            Potvrzení pro pojišťovnu
          </LocalizedClientLink>
          <button
            type="button"
            className={cx(ui.lnk, ui.red)}
            onClick={async () => {
              const reg = k.registrations?.find((r) => r.kind === "club" && r.state !== "cancelled" && r.state !== "cancel_requested")
              if (!a.remote || !reg) {
                p.toast("Odhlášení z kroužku", "Napíšeme trenérovi, ozve se ti do 2 dnů.")
                return
              }
              if (!window.confirm(`Opravdu odhlásit ${k.first} z kroužku?`)) return
              const r = await cancelRegistration(reg.id, "Odhlášení z účtu rodiče")
              p.toast(r.ok ? "Odhlášení odesláno" : "Nepovedlo se", r.ok ? "Spolek žádost vyřídí a ozve se ti." : r.error)
              if (r.ok) a.reset()
            }}
          >
            Odhlásit z kroužku
          </button>
        </div>
      </section>
    </>
  )
}
