"use client"

/*
 * Přehled — /account: nejbližší trénink, platby, pojišťovny, objednávka;
 * děti; co je potřeba; tento týden. Prázdný účet dostane úvod (přidej dítě).
 *
 * Dlaždice „Objednávka" je z Medusy (poslední objednávka), zbytek z
 * UKÁZKOVÝCH DAT (demoData) — viz useArea.
 */
import { uploadCampDoc } from "@lib/data/activities"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import type { ReactNode } from "react"

import { ROUTES, useAccount } from "../context"
import { DAYS, DAYS_LONG, MONTHS_GEN, addDays, df, fmt, sameDay, vocative } from "../lib"
import KidCard, { AddKidTile } from "../kids/KidCard"
import kidsS from "../kids/kids.module.scss"
import SessionList from "../trainings/SessionList"
import { fileToUpload } from "../useArea"
import type { OrderView } from "../types"
import { Arrow, Hl, Note, PageHead, Pill, SectionHead, cx, ui } from "../ui"
import s from "./overview.module.scss"

type Todo = { id: string; title: string; sub: string; action?: ReactNode; urgent?: boolean; done?: boolean }

export default function Overview({ orders }: { orders: OrderView[] }) {
  const p = useAccount()
  const { area: a, user, links } = p
  const today = a.today
  const first = user.first || user.email.split("@")[0]
  const hello = `AHOJ, ${vocative(first).toUpperCase()}!`
  const marker = (
    <>
      dnes je {DAYS_LONG[today.getDay()]}{" "}
      <Hl>
        {today.getDate()}. {MONTHS_GEN[today.getMonth()]}
      </Hl>
    </>
  )
  const full = !!a.data.kids.length
  /* Děti s přihláškou na kroužek → widget „Získáváte slevu 500,-" (zadání 12. 12. 2026). */
  const members = a.data.kids.filter((k) => (k.registrations ?? []).some((r) => r.kind === "club" && ["confirmed", "submitted"].includes(r.state)))

  if (!a.kids.length)
    return (
      <>
        <PageHead
          title={hello}
          marker={
            <>
              účet je <Hl>připravený</Hl>
            </>
          }
        />
        <section className={s.onb}>
          <div>
            <Note seed={751} kicker="Zatím tu nikoho nemáš" className={s.note}>
              Přidej dítě a zbytek se doplní sám — tréninky, platby, potvrzení pro pojišťovnu.
            </Note>
          </div>
          <ol className={ui.steps3}>
            <li className={ui.on}>
              <b>01</b>
              <span>
                <b>Přidej dítě</b>
                <small>Jméno, datum narození a zdravotní pojišťovna.</small>
              </span>
              <button type="button" className={cx(ui.btn, ui.btnK)} onClick={() => p.openKid()}>
                Přidat dítě
              </button>
            </li>
            <li>
              <b>02</b>
              <span>
                <b>Vyber kroužek</b>
                <small>Podle věku a místa — trenér tě pak zařadí do skupiny.</small>
              </span>
              <a className={ui.lnk} href={links.groups}>
                Kroužky
              </a>
            </li>
            <li>
              <b>03</b>
              <span>
                <b>Zaplať kurzovné</b>
                <small>Kartou nebo převodem, potvrzení pro pojišťovnu hned v účtu.</small>
              </span>
              <Pill tone="n">Brzy</Pill>
            </li>
          </ol>
        </section>
        {orders.length > 0 && <OrdersTeaser orders={orders} />}
      </>
    )

  const next = a.sessions(today, addDays(today, 13)).filter((x) => !x.excused)
  const n0 = next[0]
  const k0 = n0 && a.kid(n0.kid)
  const late = a.open.filter(a.isLate)
  const ship = orders.find((o) => o.status === "ship" || o.status === "new")
  const isToday = n0 && sameDay(n0.date, today)

  const todos: Todo[] = a.remote
    ? realTodos(a, p)
    : full
    ? [
        {
          id: "t1",
          title: "Zaplať členský příspěvek 300 Kč",
          sub: "Po splatnosti od 20. 11. · za celou rodinu",
          urgent: true,
          done: !a.open.some((c) => c.no === "C-2026-220"),
          action: (
            <LocalizedClientLink className={cx(ui.btn, ui.btnK, ui.btnSm)} href={ROUTES.platby}>
              Zaplatit
            </LocalizedClientLink>
          ),
        },
        {
          id: "t2",
          title: "Nahraj posudek o zdravotní způsobilosti",
          sub: "Ema · Letní tábor 2027 · do 31. 5. 2027",
          action: (
            <button
              type="button"
              className={cx(ui.btn, ui.btnSm)}
              onClick={() => {
                a.markDone("t2")
                p.toast("Nahráno", "posudek_ema.pdf (ukázka)")
              }}
            >
              Nahrát
            </button>
          ),
        },
        {
          id: "t3",
          title: "Požádej VZP o příspěvek na kroužek",
          sub: "Ema · až 500 Kč za rok 2026",
          done: !!a.requestThisYear("ema"),
          action: (
            <LocalizedClientLink className={cx(ui.btn, ui.btnSm)} href={ROUTES.pojistovny}>
              Vyřídit
            </LocalizedClientLink>
          ),
        },
        { id: "t4", title: "Souhlas s focením na sezónu 2026/27", sub: "Ema i Tobiáš · podepsáno 2. 9.", done: true },
      ]
    : [
        { id: "n1", title: "Počkej na zařazení do skupiny", sub: "Trenér se ozve do 2 pracovních dnů", action: <Pill tone="w">Čeká</Pill> },
        {
          id: "n2",
          title: "Zkontroluj souhlasy u dítěte",
          sub: "Focení, odchod z tréninku sám",
          action: (
            <LocalizedClientLink className={cx(ui.btn, ui.btnSm)} href={ROUTES.deti}>
              Otevřít
            </LocalizedClientLink>
          ),
        },
        { id: "n3", title: "Účet je založený", sub: "Vítej v klanu!", done: true },
      ]

  return (
    <>
      <PageHead
        title={hello}
        marker={marker}
        actions={
          full && (
            <>
              <LocalizedClientLink className={ui.btn} href={ROUTES.treninky}>
                Omluvit z tréninku
              </LocalizedClientLink>
              <LocalizedClientLink className={cx(ui.btn, ui.btnK)} href={ROUTES.platby}>
                Zaplatit
                <Arrow />
              </LocalizedClientLink>
            </>
          )
        }
      />
      {members.length > 0 && (
        <aside className={s.perk} aria-label="Sleva pro členy kroužku">
          <b>Získáváte slevu 500,-</b>
          <span>
            {members.map((k) => k.first).join(" a ")} chodí na kroužek — na letní tábory máte členskou slevu. Uplatní se sama při přihlášce.
          </span>
          <a className={cx(ui.btn, ui.btnK, ui.btnSm)} href="#aktivita-tabory" data-activity="tabory">
            Vybrat tábor
            <Arrow />
          </a>
        </aside>
      )}
      <section className={ui.blk}>
        <div className={s.tiles}>
          {n0 ? (
            <LocalizedClientLink className={cx(s.tile, s.y)} href={ROUTES.treninky}>
              <span className={ui.lab}>Nejbližší trénink</span>
              <span className={s.v}>
                {isToday ? "Dnes" : `${DAYS[n0.date.getDay()]} ${df(n0.date)}`} {n0.from}
              </span>
              {isToday && <i className={s.live} />}
              <p>
                <b>{k0?.first}</b> · {n0.title}
                <br />
                {n0.place.split(",")[0]}
              </p>
              <span className={ui.lnk}>Omluvit</span>
            </LocalizedClientLink>
          ) : (
            <div className={s.tile}>
              <span className={ui.lab}>Nejbližší trénink</span>
              <span className={cx(s.v, s.vs)}>Zatím nic</span>
              <p>Až bude dítě zařazené, uvidíš to tady.</p>
            </div>
          )}
          <LocalizedClientLink className={s.tile} href={ROUTES.platby}>
            <span className={ui.lab}>Platby</span>
            <span className={s.v}>{a.open.length ? `${a.open.length} k úhradě` : "Vše OK"}</span>
            <p>
              {late.length > 0 && (
                <>
                  <b className={s.bad}>{fmt(late.reduce((x, c) => x + c.amount, 0))} po splatnosti</b>
                  <br />
                </>
              )}
              {a.kids
                .filter((k) => k.paidTill)
                .map((k) => (
                  <span key={k.id}>
                    {k.first}: do <b>{df(a.paidTill(k) as Date, true)}</b>
                    <br />
                  </span>
                ))}
            </p>
            <span className={ui.lnk}>Zaplatit</span>
          </LocalizedClientLink>
          <LocalizedClientLink className={s.tile} href={ROUTES.pojistovny}>
            <span className={ui.lab}>Pojišťovny</span>
            <span className={s.v}>{a.claimable.length ? "až " + fmt(a.claimable.reduce((x, k) => x + a.insurer(k.insurer).amount, 0)) : "Vyřízeno"}</span>
            <p>
              {a.claimable.length ? (
                <>
                  {a.claimable.map((k) => (
                    <span key={k.id}>
                      <b>{k.first}</b> · {a.insurer(k.insurer).short}
                      <br />
                    </span>
                  ))}
                  letos ještě nečerpáno
                </>
              ) : (
                "Na letošek máte požádáno."
              )}
            </p>
            <span className={ui.lnk}>Vyřídit</span>
          </LocalizedClientLink>
          {ship ? (
            <LocalizedClientLink className={s.tile} href={ROUTES.objednavky}>
              <span className={ui.lab}>Objednávka</span>
              <span className={s.v}>{ship.status === "ship" ? "Na cestě" : "Přijato"}</span>
              <p>
                <b>{ship.no}</b>
                <br />
                {ship.shipping.label}
              </p>
              <span className={ui.lnk}>Sledovat</span>
            </LocalizedClientLink>
          ) : (
            <LocalizedClientLink className={s.tile} href={orders.length ? ROUTES.objednavky : links.shop}>
              <span className={ui.lab}>Objednávky</span>
              <span className={cx(s.v, s.vs)}>{orders.length ? `${orders.length} hotové` : "Žádné"}</span>
              <p>{orders.length ? `Poslední ${orders[0].no} · ${df(new Date(orders[0].date), true)}` : "Merch pro klan najdeš v e-shopu."}</p>
              <span className={ui.lnk}>{orders.length ? "Objednávky" : "E-shop"}</span>
            </LocalizedClientLink>
          )}
        </div>
      </section>
      <section className={ui.blk}>
        <SectionHead
          n={1}
          title="Děti"
          end={
            <LocalizedClientLink className={ui.lnk} href={ROUTES.deti}>
              Všechny
            </LocalizedClientLink>
          }
        />
        <p className={ui.sub}>
          <b>
            {a.data.household ?? "Tvůj klan."}
            {a.data.household ? "." : ""}
          </b>{" "}
          Klikni na dítě pro detail, zdraví a souhlasy.
        </p>
        <div className={kidsS.kids}>
          {a.kids.map((k) => (
            <KidCard key={k.id} kid={k} area={a} />
          ))}
          <AddKidTile onClick={() => p.openKid()} />
        </div>
      </section>
      <section className={cx(ui.blk, ui.two)}>
        <div>
          <SectionHead n={2} title="Co je potřeba" />
          <ul className={s.todo}>
            {todos.map((t, i) => {
              const done = t.done || a.done.includes(t.id)
              return (
                <li key={t.id} className={done ? s.d : t.urgent ? s.u : undefined}>
                  <i>{done ? "✓" : i + 1}</i>
                  <span>
                    <b>{t.title}</b>
                    <small>{t.sub}</small>
                  </span>
                  {!done && t.action}
                </li>
              )
            })}
          </ul>
        </div>
        <div>
          <SectionHead
            n={3}
            title="Tento týden"
            end={
              <LocalizedClientLink className={ui.lnk} href={ROUTES.treninky}>
                Rozvrh
              </LocalizedClientLink>
            }
          />
          {next.length ? (
            <SessionList sessions={next.slice(0, 5)} />
          ) : (
            <p className={ui.sub}>
              <b>Zatím volno.</b> Tréninky se objeví po zařazení do skupiny.
            </p>
          )}
        </div>
      </section>
    </>
  )
}

/** Prázdný účet, který už v e-shopu nakoupil: odkaz na objednávky. */
function OrdersTeaser({ orders }: { orders: OrderView[] }) {
  const o = orders[0]
  return (
    <section className={ui.blk} style={{ marginTop: 32 }}>
      <SectionHead
        n={1}
        title="Objednávky"
        end={
          <LocalizedClientLink className={ui.lnk} href={ROUTES.objednavky}>
            Všechny
          </LocalizedClientLink>
        }
      />
      <p className={ui.sub}>
        <b>{o.no}</b> {df(new Date(o.date), true)} · {orders.length} {orders.length === 1 ? "objednávka" : orders.length < 5 ? "objednávky" : "objednávek"} v e-shopu.
      </p>
    </section>
  )
}

/** Skutečný účet: úkoly z dat (platby, dokumenty k táboru, pojišťovny, zařazení do skupiny). */
function realTodos(a: ReturnType<typeof useAccount>["area"], p: ReturnType<typeof useAccount>): Todo[] {
  const out: Todo[] = []
  for (const c of a.open.slice(0, 3)) {
    const k = a.kid(c.kid)
    out.push({
      id: "pay-" + c.no,
      title: `Zaplať ${c.title} · ${c.amount.toLocaleString("cs-CZ")} Kč`,
      sub: `${k ? k.first + " · " : ""}${a.isLate(c) ? "po splatnosti" : "splatné"} ${c.due ? df(c.due, true) : ""}`,
      urgent: a.isLate(c),
      action: (
        <LocalizedClientLink className={cx(ui.btn, ui.btnK, ui.btnSm)} href={ROUTES.platby}>
          Zaplatit
        </LocalizedClientLink>
      ),
    })
  }
  for (const r of a.data.registrations)
    for (const d of r.missingDocs ?? []) {
      const k = a.kid(r.kid)
      out.push({
        id: `doc-${r.id}-${d.key}`,
        title: `Nahraj: ${d.title}`,
        sub: `${k ? k.first + " · " : ""}${r.title}${d.note ? " · " + d.note : ""}`,
        action: (
          <label className={cx(ui.btn, ui.btnSm)}>
            Nahrát
            <input
              type="file"
              accept="application/pdf,image/*"
              hidden
              onChange={async (e) => {
                const f = e.target.files?.[0]
                if (!f) return
                const res = await uploadCampDoc(r.id, d.key, await fileToUpload(f))
                p.toast(res.ok ? "Nahráno" : "Nepovedlo se", res.ok ? f.name : res.error)
                if (res.ok) a.reset()
              }}
            />
          </label>
        ),
      })
    }
  for (const k of a.claimable) {
    if (!a.paid.some((c) => c.kid === k.id && c.insurable)) continue
    const ins = a.insurer(k.insurer)
    out.push({
      id: "ins-" + k.id,
      title: `Požádej ${ins?.short ?? "pojišťovnu"} o příspěvek`,
      sub: `${k.first}${ins?.amount ? ` · až ${ins.amount.toLocaleString("cs-CZ")} Kč za rok` : ""}`,
      action: (
        <LocalizedClientLink className={cx(ui.btn, ui.btnSm)} href={ROUTES.pojistovny}>
          Vyřídit
        </LocalizedClientLink>
      ),
    })
  }
  for (const k of a.kids.filter((x) => x.wantedGroup))
    out.push({ id: "grp-" + k.id, title: `Počkej na zařazení: ${k.wantedGroup}`, sub: `${k.first} · trenér přihlášku potvrdí do pár dní`, action: <Pill tone="w">Čeká</Pill> })
  if (!out.length) out.push({ id: "ok", title: "Všechno je vyřízené", sub: "Nic nečeká na tebe.", done: true })
  return out
}
