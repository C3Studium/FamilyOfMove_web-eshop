"use client"

/*
 * Společný rám průvodců přihláškou (Kroužky, Tábory): tmavá vrstva přes celou
 * obrazovku jako okno „O nás", kroky nahoře, posuvné panely, lišta dole.
 *
 * Krok 01 je vždy „Úvod": vlevo text a fakta aktivity (z `ACTIVITY` a živé
 * nabídky), vpravo fotka nebo video. Další kroky si skládá každý průvodce sám
 * z `Pane`, `Card` a `KidStep`.
 */
import Image from "next/image"
import { useEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react"

import { getActivitiesAccount, type ApiKid } from "@lib/data/activities"
import { retrieveCustomer } from "@lib/data/customer"
import { mailOk, useForm } from "@modules/account/FomAccount/useForm"
import { Field, FieldGrid, cx, ui } from "@modules/account/FomAccount/ui"

import { ACTIVITY, ACTIVITY_KEYS, liveFacts, signUpHref, type ActivityKey, type Live } from "./activities"
import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { useFocusTrap, usePresence } from "./hooks"

import k from "./stepper.module.scss"

export { k }

export const DAY_LONG = ["pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota", "neděle"]
export const DAY = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"]
export const kc = (n: number | null | undefined) => (n == null ? null : `${n.toLocaleString("cs-CZ")} Kč`)

/* ── účet rodiče ────────────────────────────────────────────────────── */

export type Insurer = { code: string; short: string; name: string }
export type Account = { kids: ApiKid[]; insurers: Insurer[]; parent: { name: string; email: string; phone: string } } | null

/** Účet rodiče (děti, pojišťovny, kontakt); host = null. */
export async function loadAccount(): Promise<Account> {
  const acc = await getActivitiesAccount()
  if (!acc.ok) return null
  const c = await retrieveCustomer().catch(() => null)
  return {
    kids: acc.data.dataset.kids,
    insurers: acc.data.dataset.insurers,
    parent: { name: [c?.first_name, c?.last_name].filter(Boolean).join(" "), email: c?.email ?? "", phone: c?.phone ?? "" },
  }
}

/** Dítě chodí na kroužek (přihláška potvrzená nebo odeslaná) → členská cena tábora. */
export const isMember = (kid?: ApiKid) => (kid?.registrations ?? []).some((r) => r.kind === "club" && ["confirmed", "submitted"].includes(r.state))

/* ── formulář dítěte a rodiče ───────────────────────────────────────── */

/**
 * Formulář žije v průvodci, ne v kroku — přepnutí kroku ho nesmí vymazat.
 * Táborová pole (zdraví, kontakty) používá jen průvodce Tábory.
 */
export function useKidForm() {
  return useForm({
    child: "",
    first: "",
    last: "",
    born: "",
    insurer: "",
    parent: "",
    email: "",
    phone: "",
    call: false as boolean,
    photo: true as boolean,
    alone: false as boolean,
    share: true as boolean,
    terms: false as boolean,
    note: "",
    website: "",
    // tábor
    address: "",
    swimmer: "",
    tshirt: "",
    insured: "",
    parentPhone: "",
    parent2: "",
    parent2phone: "",
    contact: "",
    contactTel: "",
    pickupAlone: false as boolean,
    pickupPersons: "",
    allergies: "",
    medication: "",
    restrictions: "",
    diet: "",
    healthNote: "",
    health_processing: false as boolean,
  })
}
export type KidForm = ReturnType<typeof useKidForm>
type BoolKey = { [K in keyof KidForm["v"]]: KidForm["v"][K] extends boolean ? K : never }[keyof KidForm["v"]]

/** Vybrané dítě: z formuláře, jinak první z účtu, jinak nové. */
export const childOf = (f: KidForm, account: Account) => f.v.child || account?.kids[0]?.id || "new"

export function kidName(f: KidForm, account: Account) {
  const kid = account?.kids.find((x) => x.id === childOf(f, account))
  return kid ? `${kid.first} ${kid.last}` : `${f.v.first} ${f.v.last}`.trim()
}

/** Kontrola kroku „Dítě" (host: kontakt + „zavolejte mi"; účet: nové dítě s pojišťovnou). */
export function checkKid(f: KidForm, account: Account) {
  const guest = !account
  const child = childOf(f, account)
  const newKid = child === "new" || guest
  return f.check({
    first: newKid && !f.v.first.trim(),
    last: newKid && !f.v.last.trim(),
    born: newKid && !f.v.born,
    insurer: !guest && child === "new" && !f.v.insurer,
    parent: guest && !f.v.parent.trim(),
    email: guest && !mailOk(f.v.email),
    phone: guest && f.v.phone.trim().length < 9,
    call: guest && !f.v.call,
  } as never)
}

export function Chk({ f, name, children }: { f: KidForm; name: BoolKey; children: ReactNode }) {
  const invalid = (f.err as Record<string, boolean | undefined>)[name]
  return (
    <label className={cx(ui.chk, invalid && ui.chkErr)} data-invalid={invalid || undefined}>
      <input type="checkbox" checked={f.v[name] as boolean} onChange={(e) => f.setV((p) => ({ ...p, [name]: e.target.checked }))} />
      <i />
      <span>{children}</span>
    </label>
  )
}

/** Krok „Dítě": dítě z účtu nebo nové; bez účtu rodič + dítě + „zavolejte mi". */
export function KidStep({ f, account, call }: { f: KidForm; account: Account; call: string }) {
  const guest = !account
  const kids = account?.kids ?? []
  const child = childOf(f, account)
  const ins = (account?.insurers ?? []).map((i) => ({ value: i.code, label: `${i.code} · ${i.short}` }))
  return (
    <div className={k.form}>
      {guest && (
        <p className={k.acct}>
          Máš účet? <ChromeLink to="/account">Přihlas se</ChromeLink> — děti a platby pak najdeš na jednom místě.
        </p>
      )}
      {!guest && kids.length > 0 && (
        <div className={k.kids} role="radiogroup" aria-label="Dítě">
          {[...kids.map((x) => ({ id: x.id, name: `${x.first} ${x.last}`, sub: x.group || "z účtu" })), { id: "new", name: "+ Nové dítě", sub: "přidat do účtu" }].map((x) => (
            <button key={x.id} type="button" role="radio" aria-checked={child === x.id} className={k.kid} onClick={() => f.setV((p) => ({ ...p, child: x.id }))}>
              <b>{x.name}</b>
              <small>{x.sub}</small>
            </button>
          ))}
        </div>
      )}
      <FieldGrid>
        {guest && (
          <>
            <Field id="kParent" label="Rodič" autoComplete="name" value={f.v.parent} onChange={f.set("parent")} invalid={f.err.parent} shake={f.shake} error="Doplň jméno." />
            <Field id="kPhone" type="tel" label="Telefon" autoComplete="tel" value={f.v.phone} onChange={f.set("phone")} invalid={f.err.phone} shake={f.shake} error="Doplň telefon." />
            <Field id="kMail" type="email" wide label="E-mail" autoComplete="email" value={f.v.email} onChange={f.set("email")} invalid={f.err.email} shake={f.shake} error="Zkontroluj e-mail." />
          </>
        )}
        {(guest || child === "new") && (
          <>
            <Field id="kFirst" label="Jméno dítěte" value={f.v.first} onChange={f.set("first")} invalid={f.err.first} shake={f.shake} error="Doplň jméno." />
            <Field id="kLast" label="Příjmení" value={f.v.last} onChange={f.set("last")} invalid={f.err.last} shake={f.shake} error="Doplň příjmení." />
            <Field id="kBorn" type="date" label="Datum narození" value={f.v.born} onChange={f.set("born")} invalid={f.err.born} shake={f.shake} error="Vyplň datum narození." />
            {!guest && (
              <Field id="kIns" label="Zdravotní pojišťovna" value={f.v.insurer} onChange={f.set("insurer") as never} invalid={f.err.insurer} shake={f.shake} error="Vyber pojišťovnu." options={[{ value: "", label: "Vyber…" }, ...ins]} />
            )}
          </>
        )}
      </FieldGrid>
      <input className={k.hp} tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.v.website} onChange={f.set("website")} name="website" />
      {guest && (
        <Chk f={f} name="call">
          {call}
        </Chk>
      )}
    </div>
  )
}

/* ── rám ────────────────────────────────────────────────────────────── */

export function Shell({
  id,
  active,
  onClose,
  kicker,
  title,
  brush,
  labels,
  step,
  onStep,
  bodyRef,
  bar,
  children,
}: {
  id: string
  active: boolean
  onClose: () => void
  kicker: string
  title: string
  brush: string
  /** Popisky kroků; `null` = bez kroků (hotovo). */
  labels: readonly string[] | null
  step: number
  onStep: (to: number) => void
  bodyRef: RefObject<HTMLDivElement | null>
  bar?: ReactNode
  children: ReactNode
}) {
  const { mounted, on } = usePresence(active, 700)
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, active)

  useEffect(() => {
    if (!active) return
    const t = window.setTimeout(() => ref.current?.querySelector<HTMLElement>("[data-first]")?.focus({ preventScroll: true }), 80)
    return () => window.clearTimeout(t)
  }, [active])

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return
    e.preventDefault()
    onClose()
  }

  if (!mounted) return null
  return (
    <div className={k.layer} data-on={on || undefined}>
      <div className={k.backdrop} aria-hidden="true" />
      <div ref={ref} className={k.sheet} role="dialog" aria-modal="true" aria-labelledby={id} onKeyDown={onKey}>
        <header className={k.top}>
          <div className={k.titles}>
            <small>{kicker}</small>
            <h2 id={id}>{title}</h2>
            <span className={k.brush} aria-hidden="true">
              {brush}
            </span>
          </div>
          <button type="button" className={k.x} aria-label="Zavřít" onClick={onClose} data-first>
            ✕
          </button>
        </header>

        {labels && (
          <ol className={k.steps} aria-label="Kroky přihlášky">
            {labels.map((label, i) => (
              <li key={label} data-state={i === step ? "now" : i < step ? "done" : undefined}>
                <button type="button" disabled={i > step} onClick={() => i < step && onStep(i)} aria-current={i === step ? "step" : undefined}>
                  <i>{String(i + 1).padStart(2, "0")}</i>
                  <span>{label}</span>
                </button>
              </li>
            ))}
          </ol>
        )}

        <div ref={bodyRef} className={k.body} data-lenis-prevent>
          {children}
        </div>
        {bar}
      </div>
    </div>
  )
}

/** Spodní lišta: zpět, souhrn výběru uprostřed, dál. */
export function Bar({
  back,
  onBack,
  next,
  onNext,
  disabled,
  busy,
  children,
}: {
  back: string
  onBack: () => void
  next: string
  onNext: () => void
  disabled?: boolean
  busy?: boolean
  children?: ReactNode
}) {
  return (
    <footer className={k.bar}>
      <button type="button" className={k.back} onClick={onBack}>
        ← {back}
      </button>
      <span className={k.sum}>{children}</span>
      <button type="button" className={k.next} disabled={disabled || busy} onClick={onNext}>
        {busy ? "Odesílám…" : `${next} →`}
      </button>
    </footer>
  )
}

export function Pane({ kicker, title, note, children }: { kicker: string; title: string; note?: string; children: ReactNode }) {
  return (
    <section className={k.paneIn}>
      <div className={k.head}>
        <i>{kicker}</i>
        <h3>{title}</h3>
        {note && <p>{note}</p>}
      </div>
      {children}
    </section>
  )
}

export function Card({
  tone,
  tilt,
  on,
  off,
  onClick,
  big,
  sub,
  meta,
  price,
  foot,
  img,
  tick,
}: {
  tone: "cream" | "yellow" | "black"
  tilt: number
  on: boolean
  off?: boolean
  onClick: () => void
  big: string
  sub: string
  meta?: ReactNode
  price?: string
  foot?: string
  img?: string
  tick?: string
}) {
  return (
    <button
      type="button"
      className={k.card}
      data-tone={tone}
      data-on={on || undefined}
      data-full={off || undefined}
      aria-pressed={on}
      style={{ "--tilt": `${tilt}deg` } as React.CSSProperties}
      onClick={onClick}
    >
      {img && (
        <span className={k.cardPic} aria-hidden="true">
          <Image src={img} alt="" fill sizes="(min-width: 900px) 420px, 90vw" />
        </span>
      )}
      <span className={k.tape} aria-hidden="true" />
      <span className={k.cardBig}>{big}</span>
      <span className={k.cardSub}>{sub}</span>
      {meta && <span className={k.cardMeta}>{meta}</span>}
      {price && <span className={k.cardPrice}>{price}</span>}
      {foot && <span className={k.cardFoot}>{foot}</span>}
      <span className={k.cardTick} aria-hidden="true">
        {on ? "✓ vybráno" : (tick ?? "vybrat →")}
      </span>
    </button>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className={k.empty}>{children}</p>
}

/* ── 01 Úvod ────────────────────────────────────────────────────────── */

/**
 * Úvod aktivity: vlevo text a fakta (jako dřívější okno aktivity), vpravo
 * fotka, nebo video, má-li ho aktivita v `ACTIVITY[…].video`. Bez 3D.
 */
export function Intro({ which, live, perkHref }: { which: ActivityKey; live: Live | null; perkHref?: string }) {
  const { href } = useChrome()
  const info = ACTIVITY[which]
  const lf = liveFacts(which, live)
  const facts = lf.facts ?? info.facts
  const perk = lf.perk ?? info.perk
  const video = useRef<HTMLVideoElement>(null)

  /* Omezený pohyb: video stojí na prvním snímku. */
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) video.current?.pause()
  }, [])

  return (
    <section className={k.intro}>
      <div className={k.introText}>
        <p className={k.introKicker}>{info.kicker}</p>
        <h3>{info.lead}</h3>
        <p className={k.introDesc}>{info.desc}</p>
        <dl className={k.facts}>
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {perkHref ? (
          <ChromeLink to={perkHref} className={k.introPerk}>
            {perk} →
          </ChromeLink>
        ) : (
          <p className={k.introPerk}>{perk}</p>
        )}
        <nav className={k.others} aria-label="Další aktivity">
          <span>Další aktivity</span>
          <ul>
            {ACTIVITY_KEYS.filter((key) => key !== which).map((key) => (
              <li key={key}>
                <a href={href(signUpHref(key))} data-activity={key} aria-haspopup="dialog">
                  <i aria-hidden="true">{ACTIVITY[key].no}</i>
                  {ACTIVITY[key].title}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </div>
      <figure className={k.introPic}>
        {info.video ? (
          <video ref={video} src={info.video} poster={info.img} autoPlay muted loop playsInline preload="metadata" aria-label={info.alt} />
        ) : (
          <Image src={info.img} alt={info.alt} fill sizes="(min-width: 900px) 600px, 100vw" style={{ objectPosition: info.op }} priority />
        )}
        <span className={k.introNo} aria-hidden="true">
          {info.no}
        </span>
      </figure>
    </section>
  )
}

/* ── hotovo ─────────────────────────────────────────────────────────── */

export function Done({ no, msg, children, actions }: { no: string; msg: string; children?: ReactNode; actions: ReactNode }) {
  return (
    <section className={k.done} role="status">
      <p className={k.doneNo}>{no}</p>
      <h3>Hotovo, díky!</h3>
      <p>{msg}</p>
      {children}
      <div className={k.inlineBar}>{actions}</div>
    </section>
  )
}
