"use client"

/*
 * Workshopy — stejné velké okno jako Kroužky a Tábory (Stepper.tsx).
 *
 *   01 Úvod        text a fakta vlevo, fotka vpravo
 *   02 Co hledáte  dvě karty: naše workshopy / na míru (školy, firmy, festivaly)
 *   03 Výběr       naše: vypsané workshopy ze živých akcí (Studio → Akce);
 *                  když žádný není, jen věta a dál rovnou na kontakt
 *                  na míru: co to má být (workshop pro třídu, vystoupení …)
 *   04 Kontakt     formulář → poptávka (Studio → Poptávky)
 *
 * Workshopy se zatím neplatí online — vždy jde poptávka a odpovídáme do dvou
 * pracovních dnů.
 */
import { useCallback, useEffect, useRef, useState } from "react"

import { sendInquiry } from "@lib/data/activities"
import { mailOk, useForm } from "@modules/account/FomAccount/useForm"
import { Field, FieldGrid, ui } from "@modules/account/FomAccount/ui"

import { ACTIVITY, termRange, type Live, type Term } from "./activities"
import { loadLive } from "./liveOffer"
import { Bar, Card, Done, Empty, Intro, Pane, Shell, k } from "./Stepper"

type Kind = "ours" | "custom"
type Offer = { id: string; name: string; who: string; length: string; price: string }

const STEPS = ["Úvod", "Co hledáte", "Výběr", "Kontakt"] as const
const [INTRO, KIND, PICK, CONTACT] = [0, 1, 2, 3]
const NONE = "none"

const info = ACTIVITY.akce
const OFFERS: Offer[] = [
  ...(info.plan.kind === "offer" ? info.plan.offers : []),
  { id: "other", name: "Něco jiného", who: "napiš, co potřebuješ", length: "podle domluvy", price: "na poptávku" },
]

/** Vypsané workshopy a vystoupení ze živých akcí. */
const workshopsOf = (live: Live | null): Term[] =>
  (live?.komunita?.terms ?? []).filter((t) => /workshop|vystoupen/i.test(`${t.name} ${t.kind}`) || t.kind === "akce")

const spots = (free: number | null) => (free == null ? "volná místa" : free === 0 ? "plno · náhradník" : free < 5 ? `${free} volná místa` : `${free} volných míst`)

export default function WorkshopyStepper({ active, onClose }: { active: boolean; onClose: () => void }) {
  const body = useRef<HTMLDivElement>(null)
  const [live, setLive] = useState<Live | null>(null)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!active) return
    let on = true
    loadLive()
      .then((l) => on && setLive(l))
      .catch(() => null)
      .finally(() => on && setLoaded(true))
    return () => {
      on = false
    }
  }, [active])

  const [step, setStep] = useState(INTRO)
  const [dir, setDir] = useState<1 | -1>(1)
  const [kind, setKind] = useState<Kind | null>(null)
  const [pick, setPick] = useState("")
  const [offer, setOffer] = useState("")
  const [done, setDone] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const f = useForm({ name: "", email: "", phone: "", org: "", place: "", date: "", people: "", message: "", website: "" })

  useEffect(() => {
    if (!active) return
    setStep(INTRO)
    setDone(null)
    setErr("")
  }, [active])

  const list = workshopsOf(live)
  const chosen = list.find((t) => t.id === pick)
  const chosenOffer = OFFERS.find((o) => o.id === offer)

  const go = useCallback(
    (to: number) => {
      setDir(to > step ? 1 : -1)
      setStep(to)
      body.current?.scrollTo({ top: 0 })
    },
    [step]
  )

  const canNext = [true, !!kind, kind === "ours" ? !list.length || !!pick : !!offer, true][step]

  const what =
    kind === "ours"
      ? chosen
        ? `${chosen.name} · ${termRange(chosen)}`
        : "Další veřejný workshop"
      : (chosenOffer?.name ?? "Na míru")

  const submit = async () => {
    setErr("")
    const custom = kind === "custom"
    if (
      !f.check({
        name: !f.v.name.trim(),
        email: !mailOk(f.v.email),
        phone: f.v.phone.trim().length > 0 && f.v.phone.replace(/\D/g, "").length < 9,
        message: custom && offer === "other" && !f.v.message.trim(),
      })
    )
      return
    setBusy(true)
    try {
      const lines = [
        custom ? `Na míru: ${chosenOffer?.name ?? "—"}${chosenOffer && chosenOffer.id !== "other" ? ` (${chosenOffer.who}, ${chosenOffer.length})` : ""}.` : `Veřejný workshop: ${what}.`,
        kind === "ours" && !chosen ? (list.length ? "Žádný vypsaný termín nesedí — dejte vědět o dalším." : "Teď žádný workshop vypsaný není — dejte vědět o dalším.") : "",
        f.v.org.trim() ? `Škola / firma: ${f.v.org.trim()}` : "",
        f.v.message.trim() ? `Zpráva: ${f.v.message.trim()}` : "",
      ].filter(Boolean)
      const r = await sendInquiry({
        kind: custom && offer === "other" ? "other" : "workshop",
        name: f.v.name.trim(),
        email: f.v.email.trim(),
        phone: f.v.phone.trim() || undefined,
        organization: f.v.org.trim() || undefined,
        wish_date: kind === "ours" && chosen ? `${chosen.name} · ${termRange(chosen)}` : f.v.date.trim() || undefined,
        people: Number(f.v.people) || undefined,
        place: kind === "ours" ? chosen?.place : f.v.place.trim() || undefined,
        message: lines.join("\n"),
        website: f.v.website,
      })
      if (!r.ok) return setErr(r.error)
      setDone(r.data.inquiry?.no ?? "")
    } finally {
      setBusy(false)
    }
  }

  const next = () => {
    if (step === CONTACT) return void submit()
    go(step + 1)
  }

  const kicker = (i: number) => String(i + 1).padStart(2, "0")

  return (
    <Shell
      id="fom-workshopy-title"
      active={active}
      onClose={onClose}
      kicker="Poptávka · celý rok"
      title="Workshopy"
      brush="přijedeme i za vámi"
      labels={done != null ? null : STEPS}
      step={step}
      onStep={go}
      bodyRef={body}
      bar={
        done == null ? (
          <Bar
            back={step ? "Zpět" : "Zavřít"}
            onBack={() => (step ? go(step - 1) : onClose())}
            next={step === INTRO ? "Vybrat" : step === CONTACT ? "Odeslat poptávku" : "Pokračovat"}
            onNext={next}
            disabled={!canNext || (step === PICK && !loaded)}
            busy={busy}
          >
            {step > INTRO && kind ? (
              <>
                {kind === "ours" ? "Naše workshopy" : "Na míru"}
                {step >= CONTACT || (kind === "ours" ? pick : offer) ? ` · ${what}` : ""}
              </>
            ) : null}
          </Bar>
        ) : null
      }
    >
      {done != null ? (
        <Done
          no={done ? `Poptávka ${done}` : "Odesláno"}
          msg="Poptávku máme. Ozveme se do dvou pracovních dnů a domluvíme termín, místo i cenu."
          actions={
            <button type="button" className={k.next} onClick={onClose}>
              Zavřít
            </button>
          }
        />
      ) : step === INTRO ? (
        <div key="intro" className={k.pane} data-dir={dir}>
          <Intro which="akce" live={live} cta={{ label: "Vybrat workshop", onClick: () => go(KIND) }} />
        </div>
      ) : (
        <div key={step} className={k.pane} data-dir={dir}>
          {step === KIND && (
            <Pane kicker={kicker(KIND)} title="Co hledáte?" note="Veřejný workshop, na který se přihlásíš, nebo program na míru pro školu, firmu či festival.">
              <div className={k.cards} data-count="2">
                <Card
                  tone="cream"
                  tilt={-1}
                  on={kind === "ours"}
                  onClick={() => setKind("ours")}
                  label="pro veřejnost"
                  big="Naše workshopy"
                  sub="Vypsané termíny v naší hale — přijď sám, s kamarády nebo s rodinou."
                  foot={loaded ? (list.length ? `${list.length} ${list.length === 1 ? "termín" : list.length < 5 ? "termíny" : "termínů"}` : "teď bez termínu") : "načítám…"}
                  img="/fom/home/aktivity/komunita.jpg"
                />
                <Card
                  tone="cream"
                  tilt={1.2}
                  on={kind === "custom"}
                  onClick={() => setKind("custom")}
                  label="školy · firmy · festivaly"
                  big="Na míru"
                  sub="Workshop pro třídu, vystoupení, teambuilding nebo sportovní den. Přijedeme k vám."
                  foot="cena na poptávku"
                  img={info.img}
                />
              </div>
            </Pane>
          )}

          {step === PICK && kind === "ours" && (
            <Pane
              kicker={kicker(PICK)}
              title={list.length ? "Vyber workshop" : "Teď nic vypsaného"}
              note={
                list.length
                  ? "Vyber termín, nebo dej vědět, že žádný nesedí — ozveme se, až vypíšeme další."
                  : "Právě nemáme vypsaný žádný veřejný workshop. Nech nám kontakt a ozveme se, jakmile bude další."
              }
            >
              {!loaded ? (
                <Empty>Načítám workshopy…</Empty>
              ) : list.length ? (
                <>
                  <div className={k.cards}>
                    {list.map((t, i) => (
                      <Card
                        key={t.id}
                        tone="cream"
                        tilt={(i % 2 ? 1 : -1) * (0.8 + (i % 3) * 0.3)}
                        on={pick === t.id}
                        off={t.free === 0}
                        onClick={() => setPick(t.id)}
                        label={t.kind}
                        big={termRange(t)}
                        sub={t.name}
                        meta={[t.place, t.age].filter(Boolean).join(" · ")}
                        price={t.price}
                        foot={spots(t.free)}
                        tick={t.free === 0 ? "náhradník →" : undefined}
                      />
                    ))}
                  </div>
                  <div className={k.chips}>
                    <button type="button" role="radio" aria-checked={pick === NONE} className={k.chip} onClick={() => setPick(NONE)}>
                      Žádný termín mi nesedí — dejte vědět o dalším
                    </button>
                  </div>
                </>
              ) : (
                <p className={k.warn} role="status">
                  Pokračuj na kontakt — stačí jméno a e-mail. Napiš klidně, o jaký workshop bys měl(a) zájem.
                </p>
              )}
            </Pane>
          )}

          {step === PICK && kind === "custom" && (
            <Pane kicker={kicker(PICK)} title="Co to má být?" note="Vyber, co je nejblíž. Podrobnosti doladíme spolu — termín, místo i cenu podle počtu lidí.">
              <div className={k.cards} data-small>
                {OFFERS.map((o, i) => (
                  <Card
                    key={o.id}
                    tone="cream"
                    tilt={(i % 2 ? 1 : -1) * (0.6 + (i % 3) * 0.3)}
                    on={offer === o.id}
                    onClick={() => setOffer(o.id)}
                    label={o.who}
                    big={o.name}
                    sub={o.length}
                    price={o.price}
                  />
                ))}
              </div>
            </Pane>
          )}

          {step === CONTACT && (
            <Pane
              kicker={kicker(CONTACT)}
              title="Kam se ozvat?"
              note={kind === "custom" ? "Napiš, pro koho to je, kdy a kde. Odpovíme do dvou pracovních dnů." : "Ozveme se do dvou pracovních dnů a potvrdíme místo."}
            >
              <div className={k.form}>
                <FieldGrid>
                  <Field id="wName" label="Jméno a příjmení" autoComplete="name" value={f.v.name} onChange={f.set("name")} invalid={f.err.name} shake={f.shake} error="Doplň jméno." />
                  <Field id="wPhone" type="tel" label="Telefon" hint="nepovinné" autoComplete="tel" value={f.v.phone} onChange={f.set("phone")} invalid={f.err.phone} shake={f.shake} error="Zkontroluj telefon." />
                  <Field id="wMail" type="email" wide label="E-mail" autoComplete="email" value={f.v.email} onChange={f.set("email")} invalid={f.err.email} shake={f.shake} error="Zkontroluj e-mail." />
                  {kind === "custom" && (
                    <>
                      <Field id="wOrg" wide label="Škola / firma / festival" hint="nepovinné" autoComplete="organization" value={f.v.org} onChange={f.set("org")} />
                      <Field id="wPlace" label="Kde" hint="město, místo" value={f.v.place} onChange={f.set("place")} />
                      <Field id="wDate" label="Kdy" hint="datum nebo období" value={f.v.date} onChange={f.set("date")} />
                    </>
                  )}
                  <Field id="wPeople" type="number" min={1} label={kind === "custom" ? "Kolik lidí" : "Kolik vás přijde"} hint="přibližně" value={f.v.people} onChange={f.set("people")} />
                  <Field
                    id="wMsg"
                    wide
                    multiline
                    label={kind === "custom" ? "Co si představujete" : "Zpráva"}
                    hint={kind === "custom" && offer === "other" ? undefined : "nepovinné"}
                    value={f.v.message}
                    onChange={f.set("message") as never}
                    invalid={f.err.message}
                    shake={f.shake}
                    error="Napiš pár slov, co potřebujete."
                  />
                </FieldGrid>
                <input className={k.hp} tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.v.website} onChange={f.set("website")} name="website" />
              </div>
              {err && (
                <p className={ui.formErr} role="alert">
                  {err}
                </p>
              )}
            </Pane>
          )}
        </div>
      )}
    </Shell>
  )
}
