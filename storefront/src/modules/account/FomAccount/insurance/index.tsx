"use client"

/*
 * Pojišťovny — /account/pojistovny: stav po dětech, průvodce žádostí
 * (potvrzení klubu v PDF nebo formulář pojišťovny), žádosti, kolik která
 * pojišťovna dává. UKÁZKOVÁ DATA (demoData); částky jsou orientační.
 */
import { emailInsuranceConfirmation } from "@lib/data/activities"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useRef, useState, type ReactNode } from "react"

import { ROUTES, useAccount } from "../context"
import { ageOf, df, fmt, years } from "../lib"
import type { AccountDataSet, Charge, Insurer, Kid } from "../types"
import { Arrow, Empty, Hl, KidChip, Note, PageHead, Pill, SectionHead, cx, kidVars, ui } from "../ui"
import s from "./insurance.module.scss"

type Wizard = { step: number; kid: string | null; insurer: string | null; charge: string | null; how: "pdf" | "form" | null; file: string | null }
const emptyWizard: Wizard = { step: 1, kid: null, insurer: null, charge: null, how: null, file: null }
const STEPS = ["Dítě", "Pojišťovna", "Platba", "Způsob", "Hotovo"]

export default function Insurance() {
  const p = useAccount()
  const a = p.area
  const [w, setW] = useState<Wizard>(emptyWizard)
  const kids = a.kids.filter((k) => k.insurer)
  const start = (id: string) => {
    const r = a.requestThisYear(id)
    if (r?.status === "wait") return p.toast("Žádost už běží", r.text)
    setW({ ...emptyWizard, step: 2, kid: id, insurer: a.kid(id)?.insurer ?? null })
    document.getElementById("zadost")?.scrollIntoView({ behavior: "smooth" })
  }
  return (
    <>
      <PageHead
        title="POJIŠŤOVNY"
        marker={
          <>
            peníze zpátky <Hl>za kroužek</Hl>
          </>
        }
      />
      <p className={s.lead}>
        Zdravotní pojišťovny přispívají dětem na pohybové kroužky a tábory. Potřebují jen <b>potvrzení o zaplacení</b> — to si tady vystavíš sám,
        nebo nahraješ formulář pojišťovny a my ho potvrdíme.
      </p>
      {kids.length > 0 && (
        <section className={ui.blk}>
          <SectionHead n={1} title={`Vaše děti · ${a.today.getFullYear()}`} />
          <div className={s.claim}>
            {kids.map((k) => {
              const i = a.insurer(k.insurer)
              const r = a.requestThisYear(k.id)
              const [txt, tone, pct] = r
                ? r.status === "wait"
                  ? (["Čeká na potvrzení klubu", "w", 0.5] as const)
                  : (["Potvrzení vystaveno", "", 1] as const)
                : (["Letos nečerpáno", "y", 0] as const)
              return (
                <div key={k.id} className={s.clc} style={kidVars(k)}>
                  <header>
                    <KidChip kid={k} />
                    <span>
                      <b>{k.first}</b>
                      <small>
                        {i.code} · {i.name}
                      </small>
                    </span>
                  </header>
                  <Pill tone={tone}>{txt}</Pill>
                  <div className={s.bar}>
                    <i style={{ ["--p" as string]: `${pct * 100}%` }} />
                  </div>
                  <p>
                    <span>{pct ? "Požádáno" : "Můžeš čerpat"}</span>
                    <b>až {fmt(i.amount)}</b>
                  </p>
                  {pct < 1 ? (
                    <button type="button" className={cx(ui.btn, !pct && ui.btnK)} onClick={() => start(k.id)}>
                      {pct ? "Detail žádosti" : "Vyřídit příspěvek"}
                      <Arrow />
                    </button>
                  ) : (
                    <button type="button" className={ui.btn} onClick={() => p.download(`Potvrzení ${k.first}`, a.requestThisYear(k.id)?.doc)}>
                      Stáhnout potvrzení
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </section>
      )}
      <section className={ui.blk} id="zadost">
        <SectionHead n={2} title="Nová žádost" note="4 kroky, 1 minuta" />
        <ClaimWizard w={w} setW={setW} />
      </section>
      <section className={ui.blk}>
        <SectionHead n={3} title="Žádosti" />
        {a.requests.length ? (
          <div className={ui.tbl}>
            {a.requests.map((r) => {
              const k = a.kid(r.kid)
              const i = a.insurer(r.insurer)
              return (
                <div key={r.no} className={s.req}>
                  <span>
                    <b>
                      {k?.first} · {i.short}
                    </b>
                    <small>
                      {r.no} · {r.text}
                    </small>
                  </span>
                  <span>{df(r.date, true)}</span>
                  <span>{r.status === "wait" ? <Pill tone="w">Čeká na klub</Pill> : <Pill>Vystaveno</Pill>}</span>
                  <span>
                    {r.status === "done" ? (
                      <button type="button" className={ui.lnk} onClick={() => p.download(r.no, r.doc)}>
                        PDF
                      </button>
                    ) : (
                      a.remote ? (
                        <span className={ui.sub}>čeká na spolek</span>
                      ) : (
                        <button type="button" className={ui.lnk} onClick={() => p.toast("Urgováno", "Připomněli jsme to pokladníkovi klubu.")}>
                          Urgovat
                        </button>
                      )
                    )}
                  </span>
                </div>
              )
            })}
          </div>
        ) : (
          <p className={ui.sub}>
            <b>Zatím žádné.</b> První vyřídíš nahoře.
          </p>
        )}
      </section>
      <section className={ui.blk}>
        <SectionHead n={4} title="Kolik dávají" note="Orientační částky — každá pojišťovna je mění, aktuální podmínky jsou na jejím webu." />
        <div className={s.ins}>
          {a.data.insurers.map((i) => {
            const mine = kids.some((k) => k.insurer === i.code)
            return (
              <div key={i.code} className={mine ? s.mine : undefined}>
                {mine && <span className={s.tag}>vaše</span>}
                <span className={s.cd}>
                  {i.code} · {i.short}
                </span>
                <b>{i.name}</b>
                <span className={s.amt}>až {fmt(i.amount)}</span>
                <small>{i.how}</small>
              </div>
            )
          })}
        </div>
      </section>
    </>
  )
}

/** 1 Dítě → 2 Pojišťovna → 3 Platba → 4 potvrzení klubu / formulář pojišťovny → 5 hotovo. */
function ClaimWizard({ w, setW }: { w: Wizard; setW: (w: Wizard) => void }) {
  const p = useAccount()
  const a = p.area
  const fileRef = useRef<File | null>(null)
  const kids = a.kids.filter((k) => k.insurer)
  const [err, setErr] = useState(0)
  const [drag, setDrag] = useState(false)
  if (!kids.length)
    return (
      <Empty seed={791} kicker="Nejdřív dítě" text="Přidej dítě s pojišťovnou a zaplacené kurzovné — pak tu vystavíš potvrzení.">
        <button type="button" className={cx(ui.cta, ui.ctaK)} onClick={() => p.openKid()}>
          Přidat dítě
          <Arrow />
        </button>
      </Empty>
    )
  const k = a.kid(w.kid)
  const ins = w.insurer ? a.insurer(w.insurer) : undefined
  const charge = a.charges.find((c) => c.no === w.charge)
  const pays = k ? a.paid.filter((c) => c.kid === k.id && c.insurable) : []
  const set = (d: Partial<Wizard>) => setW({ ...w, ...d })
  const next = () => {
    const ok = [true, !!w.kid, !!w.insurer, !!w.charge, w.how === "pdf" || (w.how === "form" && !!w.file)][w.step]
    if (!ok) {
      setErr((n) => n + 1)
      p.toast("Ještě vyber", w.step === 4 && w.how === "form" ? "Nahraj formulář pojišťovny" : "Klikni na jednu z možností")
      return
    }
    if (w.step === 4 && w.kid && w.insurer && w.charge && ins)
      a.addRequest(
        {
        no: `R-${a.today.getFullYear()}-0${40 + a.requests.length}`,
        kid: w.kid,
        insurer: w.insurer,
        charge: w.charge,
        status: w.how === "pdf" ? "done" : "wait",
        date: new Date(a.today),
        text: w.how === "pdf" ? "Potvrzení o úhradě vystaveno" : `Formulář ${ins.short} nahrán — potvrdíme do 5 pracovních dnů`,
        },
        w.how === "form" ? fileRef.current : null
      )
    set({ step: w.step + 1 })
  }
  const file = (f?: File) => {
    fileRef.current = f ?? null
    if (f) set({ file: f.name })
  }

  let body: ReactNode = null
  if (w.step === 1)
    body = (
      <>
        <p className={ui.sub}>
          <b>Pro koho?</b>
        </p>
        <div className={s.chs}>
          {kids.map((x) => (
            <button
              key={x.id}
              type="button"
              aria-pressed={w.kid === x.id}
              className={cx(s.ch, w.kid === x.id && s.chOn)}
              style={kidVars(x)}
              onClick={() => set({ kid: x.id, insurer: x.insurer, charge: null })}
            >
              <b>
                {x.first} {x.last}
              </b>
              <small>
                {ageOf(x.born, a.today)} {years(ageOf(x.born, a.today))} · {a.insurer(x.insurer).short}
              </small>
            </button>
          ))}
        </div>
      </>
    )
  if (w.step === 2)
    body = (
      <>
        <p className={ui.sub}>
          <b>U které pojišťovny?</b> Předvyplnili jsme podle údajů dítěte.
        </p>
        <div className={s.chs}>
          {a.data.insurers.map((x) => (
            <button key={x.code} type="button" aria-pressed={w.insurer === x.code} className={cx(s.ch, w.insurer === x.code && s.chOn)} onClick={() => set({ insurer: x.code, how: null })}>
              <b>
                {x.code} · {x.short}
              </b>
              <small>
                až {fmt(x.amount)} · {x.how}
              </small>
            </button>
          ))}
        </div>
      </>
    )
  if (w.step === 3)
    body = (
      <>
        <p className={ui.sub}>
          <b>Kterou platbu doložit?</b> Pojišťovny chtějí platbu z posledních 12 měsíců.
        </p>
        {pays.length ? (
          <div className={s.chs}>
            {pays.map((c) => (
              <button key={c.no} type="button" aria-pressed={w.charge === c.no} className={cx(s.ch, w.charge === c.no && s.chOn)} onClick={() => set({ charge: c.no })}>
                <b>{c.title.split("·")[1]?.trim() ?? c.title}</b>
                <small>
                  {fmt(c.amount)} · zaplaceno {c.paid ? df(c.paid, true) : ""}
                </small>
              </button>
            ))}
          </div>
        ) : (
          <p className={ui.help}>
            Zatím tu není žádná zaplacená platba. <LocalizedClientLink href={ROUTES.platby}>Zaplatit kurzovné</LocalizedClientLink>
          </p>
        )}
      </>
    )
  if (w.step === 4 && ins)
    body = (
      <>
        <p className={ui.sub}>
          <b>Jak to pojišťovna chce?</b>{" "}
          {ins.ownForm ? `${ins.short} chce vlastní formulář — nahraj ho, potvrdíme ho za tebe.` : `${ins.short} stačí naše potvrzení o úhradě.`}
        </p>
        <div className={s.chs}>
          <button type="button" aria-pressed={w.how === "pdf"} className={cx(s.ch, w.how === "pdf" && s.chOn)} onClick={() => set({ how: "pdf" })}>
            <b>Potvrzení od klubu</b>
            <small>PDF hned · podpis a razítko FoM</small>
          </button>
          <button type="button" aria-pressed={w.how === "form"} className={cx(s.ch, w.how === "form" && s.chOn)} onClick={() => set({ how: "form" })}>
            <b>Formulář pojišťovny</b>
            <small>Nahraješ, potvrdíme do 5 pracovních dnů</small>
          </button>
        </div>
        {w.how === "form" && (
          <label
            className={cx(s.upl, w.file && s.uplHas, drag && s.uplDrag)}
            onDragOver={(e) => {
              e.preventDefault()
              setDrag(true)
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDrag(false)
              file(e.dataTransfer.files[0])
            }}
          >
            <input type="file" accept=".pdf,image/*" className="sr-only" style={{ position: "absolute", opacity: 0, width: 1, height: 1 }} onChange={(e) => file(e.target.files?.[0])} />
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 16V4M7 9l5-5 5 5M4 16v4h16v-4" />
            </svg>
            <span>
              {w.file ? (
                <>
                  <b>{w.file}</b> · nahráno ✓
                </>
              ) : (
                <>
                  <b>Vyber soubor</b> nebo ho sem přetáhni · PDF nebo fotka
                </>
              )}
            </span>
          </label>
        )}
      </>
    )
  if (w.step === 5 && k && ins)
    body =
      w.how === "pdf" ? (
        <div className={s.done}>
          <div>
            <p className={ui.mkr} style={{ fontSize: 24 }}>
              hotovo, <Hl>stáhni si ho</Hl>
            </p>
            <ol className={ui.steps3} style={{ marginTop: 16 }}>
              <li className={ui.on}>
                <b>1</b>
                <span>
                  <b>Stáhni potvrzení</b>
                  <small>PDF s podpisem a razítkem klubu.</small>
                </span>
              </li>
              <li>
                <b>2</b>
                <span>
                  <b>Pošli ho {ins.short}</b>
                  <small>Přes klientský portál nebo na pobočce, spolu s jejich žádostí.</small>
                </span>
              </li>
              <li>
                <b>3</b>
                <span>
                  <b>Peníze přijdou na účet</b>
                  <small>Obvykle do 30 dnů od schválení.</small>
                </span>
              </li>
            </ol>
            <div className={s.acts}>
              <button type="button" className={cx(ui.btn, ui.btnK)} onClick={() => p.download(`Potvrzení ${k.first} ${ins.short}`, a.requestThisYear(k.id)?.doc)}>
                Stáhnout PDF
                <Arrow />
              </button>
              <button type="button" className={ui.btn} onClick={async () => {
                  const no = a.requestThisYear(k.id)?.no
                  if (a.remote && no) {
                    const r = await emailInsuranceConfirmation(no)
                    p.toast(r.ok ? "Odesláno" : "Nepovedlo se", r.ok ? `Potvrzení jsme poslali na ${p.user.email}` : r.error)
                  } else p.toast("Odesláno", `Potvrzení jsme poslali na ${p.user.email}`)
                }}>
                Poslat na e-mail
              </button>
              <button type="button" className={ui.lnk} onClick={() => setW(emptyWizard)}>
                Další žádost
              </button>
            </div>
          </div>
          <ConfirmationDoc kid={k} insurer={ins} charge={charge} data={a.data} today={a.today} />
        </div>
      ) : (
        <div className={s.taken}>
          <Note seed={801} kicker="Převzato">
            Formulář {ins.short} pro {k.first} máme. Potvrdíme ho do 5 pracovních dnů.
          </Note>
          <p>
            Až bude potvrzený, pošleme ti e-mail a najdeš ho dole v žádostech.{" "}
            <button type="button" className={ui.lnk} onClick={() => setW(emptyWizard)}>
              Další žádost
            </button>
          </p>
        </div>
      )

  return (
    <div className={s.wiz} data-s={err ? err % 2 : undefined}>
      <div className={s.ws} aria-label={`Krok ${w.step} z 5`}>
        {STEPS.map((t, j) => (
          <span key={t} style={{ display: "contents" }}>
            {j > 0 && <i />}
            <span className={cx(j + 1 === w.step && s.wsOn, j + 1 < w.step && s.wsOk)} aria-current={j + 1 === w.step ? "step" : undefined}>
              <b>0{j + 1}</b>
              <em>{t}</em>
            </span>
          </span>
        ))}
      </div>
      {body}
      {w.step < 5 && (
        <div className={s.nav}>
          {w.step > 1 ? (
            <button type="button" className={ui.lnk} onClick={() => set({ step: w.step - 1 })}>
              ← Zpět
            </button>
          ) : (
            <span />
          )}
          <button type="button" className={cx(ui.cta, ui.ctaK)} onClick={next}>
            <span>{w.step === 4 ? "Vystavit" : "Pokračovat"}</span>
            <Arrow />
          </button>
        </div>
      )}
    </div>
  )
}

/** Náhled vystaveného „Potvrzení o úhradě" (klub, dítě, pojišťovna, platba, podpis a razítko). */
function ConfirmationDoc({ kid: k, insurer: i, charge: c, data, today }: { kid: Kid; insurer: Insurer; charge?: Charge; data: AccountDataSet; today: Date }) {
  return (
    <div className={s.doc}>
      <div className={s.org}>
        <div>
          <h4>Potvrzení o úhradě</h4>
          <small>pohybové aktivity dítěte · pro zdravotní pojišťovnu</small>
        </div>
        <div style={{ textAlign: "right" }}>
          <b>{data.club.name}</b>
          <small>
            IČO {data.club.ico} · {data.club.city}
          </small>
        </div>
      </div>
      <dl>
        <div>
          <dt>Jméno dítěte</dt>
          <dd>
            {k.first} {k.last}
          </dd>
        </div>
        <div>
          <dt>Datum narození</dt>
          <dd>{df(k.born, true)}</dd>
        </div>
        <div>
          <dt>Pojišťovna</dt>
          <dd>
            {i.code} · {i.name}
          </dd>
        </div>
        <div>
          <dt>Aktivita</dt>
          <dd>Parkour — {k.group}</dd>
        </div>
        <div>
          <dt>Období</dt>
          <dd>{c?.sub.split("·")[1]?.trim() ?? "2026/27"}</dd>
        </div>
        <div>
          <dt>Uhrazeno</dt>
          <dd>{c?.paid ? `${fmt(c.amount)} · ${df(c.paid, true)}` : "—"}</dd>
        </div>
        <div>
          <dt>Doklad</dt>
          <dd>{c?.no ?? "—"}</dd>
        </div>
      </dl>
      <p>Potvrzujeme, že výše uvedená částka byla uhrazena za pravidelnou pohybovou aktivitu pod vedením kvalifikovaného trenéra.</p>
      <div className={s.sig}>
        <div>
          <span>{data.club.signer}</span>
          <small>statutární zástupce</small>
        </div>
        <span className={s.stamp}>
          <span>
            <b>FoM</b>
            {data.club.name.replace(" z.s.", "")}
            <br />
            z.s. · {data.club.city}
          </span>
        </span>
        <div style={{ textAlign: "right" }}>
          V {data.club.city === "Písek" ? "Písku" : data.club.city} {df(today, true)}
        </div>
      </div>
    </div>
  )
}
