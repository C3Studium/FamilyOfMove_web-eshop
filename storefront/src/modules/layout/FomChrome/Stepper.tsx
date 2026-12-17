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
import { useParams, useRouter } from "next/navigation"
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react"

import { getActivitiesAccount, type ApiKid } from "@lib/data/activities"
import { login, retrieveCustomer, signup } from "@lib/data/customer"
import { mailOk, useForm } from "@modules/account/FomAccount/useForm"
import DateField, { bornView, todayIso } from "@modules/account/FomAccount/DateField"
import { Field, FieldGrid, Meter, cx, strength, ui } from "@modules/account/FomAccount/ui"

import { ACTIVITY, liveFacts, type ActivityKey, type Live } from "./activities"
import StreetScene from "@modules/street-scene"
import { ACTIVITY_ITEMS, activityWords } from "@modules/street-scene/words"
import ChromeLink from "./ChromeLink"
import { clearDraft, readDraft, saveDraft, type Draft } from "./draft"
import { useFocusTrap, usePresence } from "./hooks"

import k from "./stepper.module.scss"

export { k, clearDraft, readDraft, saveDraft, type Draft }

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

/** Co průvodce udělá, když se host v kroku „Dítě" přihlásí nebo zaregistruje. */
export type AuthHooks = {
  /** Uloží rozepsanou přihlášku (před registrací — pro návrat z ověřovacího e-mailu). */
  save: () => void
  /** Znovu načte účet; průvodce zůstane na stejném kroku. */
  onAuthed: () => Promise<boolean>
}

/** Krok „Dítě": dítě z účtu nebo nové; bez účtu rodič + dítě + „zavolejte mi", vedle registrace / přihlášení. */
export function KidStep({ f, account, call, auth }: { f: KidForm; account: Account; call: string; auth?: AuthHooks }) {
  const guest = !account
  const form = <KidFields f={f} account={account} call={call} />
  if (!guest || !auth) return form
  return (
    <div className={k.kidGrid}>
      {form}
      <AuthAside f={f} auth={auth} />
    </div>
  )
}

function KidFields({ f, account, call }: { f: KidForm; account: Account; call: string }) {
  const guest = !account
  const kids = account?.kids ?? []
  const child = childOf(f, account)
  const ins = (account?.insurers ?? []).map((i) => ({ value: i.code, label: `${i.code} · ${i.short}` }))
  return (
    <div className={k.form}>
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
            <DateField id="kBorn" label="Datum narození" view={bornView()} max={todayIso()} value={f.v.born} onChange={f.set("born")} invalid={f.err.born} shake={f.shake} error="Vyplň datum narození." />
            {!guest && (
              <Field id="kIns" label="Zdravotní pojišťovna" value={f.v.insurer} onChange={f.set("insurer") as never} invalid={f.err.insurer} shake={f.shake} error="Vyber pojišťovnu." options={[{ value: "", label: "Vyber…" }, ...ins]} />
            )}
          </>
        )}
      </FieldGrid>
      <input className={k.hp} tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.v.website} onChange={f.set("website")} name="website" />
      {guest && (
        <div className={k.call}>
          <Chk f={f} name="call">
            {call}
          </Chk>
        </div>
      )}
    </div>
  )
}

const PW_HINT = ["Aspoň 8 znaků, číslo a velké písmeno.", "Slabé — přidej číslo nebo velké písmeno.", "Ujde to.", "Dobré heslo.", "Silné heslo"]

/**
 * Vedle formuláře hosta: založit účet (stačí heslo — jméno, e-mail a telefon
 * se vezmou z formuláře vlevo) nebo se přihlásit. Na širokém displeji rovnou
 * otevřené, na telefonu dvě tlačítka. Po úspěchu průvodce načte účet a zůstane
 * na stejném kroku se vším, co bylo vyplněné.
 */
function AuthAside({ f, auth }: { f: KidForm; auth: AuthHooks }) {
  const router = useRouter()
  const { countryCode } = useParams<{ countryCode?: string }>() ?? {}
  const [mode, setMode] = useState<"reg" | "login" | null>(null)
  const [pw, setPw] = useState("")
  const [mail, setMail] = useState("")
  const [terms, setTerms] = useState(false)
  const [eye, setEye] = useState(false)
  const [bad, setBad] = useState<{ pw?: boolean; terms?: boolean; mail?: boolean }>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const st = strength(pw)
  // Telefon (na výšku i naležato): účet je šuplík u pravého okraje — svislá
  // lišta „Založ si účet", klepnutím vyjede panel zprava doleva.
  const [phone, setPhone] = useState(false)
  const [drawer, setDrawer] = useState(false)

  useEffect(() => {
    if (window.matchMedia("(min-width: 1024px) and (orientation: landscape)").matches) setMode("reg")
    const mq = window.matchMedia(DRAWER_MQ)
    const sync = () => setPhone(mq.matches)
    sync()
    mq.addEventListener("change", sync)
    return () => mq.removeEventListener("change", sync)
  }, [])

  const pick = (m: "reg" | "login") => {
    setMode(m)
    setError("")
    setBad({})
    if (m === "login" && !mail) setMail(f.v.email)
  }

  const finish = async () => {
    const ok = await auth.onAuthed()
    router.refresh()
    if (!ok) setError("Účet je hotový, ale nepodařilo se ho načíst. Zavři okno a otevři přihlášku znovu — údaje zůstanou.")
  }

  const register = async () => {
    setError("")
    const [first, ...rest] = f.v.parent.trim().split(/\s+/)
    const last = rest.join(" ")
    const phone = f.v.phone.replace(/\D/g, "").replace(/^420/, "")
    const okLeft = f.check({ parent: !first || !last, email: !mailOk(f.v.email), phone: phone.length !== 9 } as never)
    const nextBad = { pw: st < 2 || pw.length < 8, terms: !terms }
    setBad(nextBad)
    if (!okLeft) return setError("Doplň vlevo jméno a příjmení rodiče, e-mail a telefon — z nich účet založíme.")
    if (nextBad.pw || nextBad.terms) return
    setBusy(true)
    try {
      auth.save()
      const fd = new FormData()
      fd.set("first_name", first)
      fd.set("last_name", last)
      fd.set("email", f.v.email.trim())
      fd.set("phone", f.v.phone.trim())
      fd.set("password", pw)
      fd.set("country_code", countryCode ?? "")
      const res = await signup(null, fd)
      if (typeof res === "string" && res) return setError(res)
      await finish()
    } catch {
      setError("Účet se nepodařilo založit. Zkus to prosím znovu.")
    } finally {
      setBusy(false)
    }
  }

  const signIn = async () => {
    setError("")
    const nextBad = { mail: !mailOk(mail), pw: pw.length < 6 }
    setBad(nextBad)
    if (nextBad.mail || nextBad.pw) return
    setBusy(true)
    try {
      const fd = new FormData()
      fd.set("email", mail.trim())
      fd.set("password", pw)
      const res = await login(null, fd)
      if (typeof res === "string" && res) return setError(res)
      await finish()
    } catch {
      setError("Přihlášení se nepovedlo. Zkus to prosím znovu.")
    } finally {
      setBusy(false)
    }
  }

  const pwField = (
    <Field
      id={mode === "reg" ? "aNewPw" : "aPw"}
      type={eye ? "text" : "password"}
      label="Heslo"
      autoComplete={mode === "reg" ? "new-password" : "current-password"}
      placeholder={mode === "reg" ? "aspoň 8 znaků" : "••••••••"}
      value={pw}
      onChange={(e) => setPw(e.target.value)}
      invalid={bad.pw}
      error={mode === "reg" ? "Heslo je moc slabé." : "Heslo má aspoň 6 znaků."}
      addon={
        <button type="button" onClick={() => setEye((x) => !x)} aria-pressed={eye}>
          {eye ? "Skrýt" : "Ukázat"}
        </button>
      }
      below={
        mode === "reg" ? (
          <>
            <Meter value={pw} />
            <small>{PW_HINT[st]}</small>
          </>
        ) : undefined
      }
    />
  )

  return (
    <aside
      className={k.auth}
      aria-label="Účet rodiče"
      data-open={drawer || undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape" && drawer) {
          e.stopPropagation()
          setDrawer(false)
        }
      }}
    >
      <button type="button" className={k.authTab} aria-expanded={drawer} onClick={() => setDrawer((o) => !o)}>
        <span>{drawer ? "Zpět k přihlášce" : mode === "login" ? "Přihlas se" : "Založ si účet"}</span>
        <i aria-hidden="true">{drawer ? "→" : "←"}</i>
      </button>
      <div className={k.authIn} inert={phone && !drawer ? true : undefined}>
      <i className={k.authKick}>Se účtem rychleji</i>
      <h4 className={k.authTitle}>{mode === "login" ? "Přihlas se" : "Založ si účet"}</h4>
      <p className={k.authLede}>S účtem si den a čas tréninku změníš sám, kdykoli. Platby, omluvenky i potvrzení pro pojišťovnu máš na jednom místě.</p>

      {!mode && (
        <div className={k.authPick}>
          <button type="button" className={k.authMain} onClick={() => pick("reg")}>
            Založit účet →
          </button>
          <button type="button" className={k.authAlt} onClick={() => pick("login")}>
            Mám účet — přihlásit se
          </button>
        </div>
      )}

      {mode && (
        <>
          <div className={k.authTabs} role="tablist" aria-label="Účet">
            <button type="button" role="tab" aria-selected={mode === "reg"} onClick={() => pick("reg")}>
              Nový účet
            </button>
            <button type="button" role="tab" aria-selected={mode === "login"} onClick={() => pick("login")}>
              Přihlášení
            </button>
          </div>
          <form
            noValidate
            className={k.authForm}
            onSubmit={(e) => {
              e.preventDefault()
              void (mode === "reg" ? register() : signIn())
            }}
          >
            {mode === "reg" ? (
              <>
                <p className={k.authUses}>
                  Jméno, e-mail a telefon vezmeme z formuláře{f.v.email ? <> — účet bude na <b>{f.v.email}</b></> : null}.
                </p>
                {pwField}
                <label className={cx(ui.chk, bad.terms && ui.chkErr)} data-invalid={bad.terms || undefined}>
                  <input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} />
                  <i />
                  <span>
                    Souhlasím s <ChromeLink to="/smluvni-podminky">podmínkami</ChromeLink> a beru na vědomí <ChromeLink to="/ochrana-osobnich-udaju">zpracování údajů</ChromeLink>.
                  </span>
                </label>
              </>
            ) : (
              <>
                <Field id="aMail" type="email" label="E-mail" autoComplete="email" value={mail} onChange={(e) => setMail(e.target.value)} invalid={bad.mail} error="Zadej platný e-mail." />
                {pwField}
                <ChromeLink to="/account?v=heslo" className={k.authForgot}>
                  Zapomenuté heslo?
                </ChromeLink>
              </>
            )}
            {error && (
              <p className={ui.formErr} role="alert">
                {error}
              </p>
            )}
            <button type="submit" className={k.authMain} disabled={busy}>
              {busy ? (mode === "reg" ? "Zakládám účet…" : "Přihlašuji…") : mode === "reg" ? "Založit účet a pokračovat →" : "Přihlásit a pokračovat →"}
            </button>
            {mode === "reg" && <small className={k.authNote}>Pošleme ti e-mail k ověření adresy. Přihlášku můžeš dokončit hned, údaje tu zůstanou.</small>}
          </form>
        </>
      )}
      </div>
    </aside>
  )
}

/** Kdy je účet šuplíkem (shodně se `stepper.module.scss` → `.auth` šuplík). */
const DRAWER_MQ = "(max-width: 749.98px) and (orientation: portrait), (max-height: 520px) and (orientation: landscape)"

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

  /* Pouliční scéna za průvodcem: tatáž jako za stránkou (street-scene), role
     „modal" — scéna stránky pod oknem se mezitím zastaví, kreslí jen jedna.
     Připojí se až po nástupu okna (jako O nás), jinak by nástup cukl. */
  const [sceneOn, setSceneOn] = useState(false)
  useEffect(() => {
    if (!active) return setSceneOn(false)
    const t = window.setTimeout(() => setSceneOn(true), 480)
    return () => window.clearTimeout(t)
  }, [active])
  const sceneKey = /tabory/.test(id) ? "tabory" : /workshop/.test(id) ? "workshopy" : "krouzky"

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
      {sceneOn ? (
        <div className={k.sceneSet} data-tone="dark" aria-hidden="true">
          <StreetScene
            className={k.street}
            role="modal"
            words={activityWords(sceneKey)}
            items={ACTIVITY_ITEMS}
            opacity={{ light: 0.3, dark: 0.26 }}
            life={0.4}
          />
        </div>
      ) : null}
      <div ref={ref} className={k.sheet} data-compact={(labels && step > 0) || undefined} role="dialog" aria-modal="true" aria-labelledby={id} onKeyDown={onKey}>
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
  label,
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
  /** Štítek nad nadpisem (druh tábora…). */
  label?: string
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
      {label && <span className={k.cardLabel}>{label}</span>}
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
export function Intro({
  which,
  live,
  perkHref,
  cta,
}: {
  which: ActivityKey
  live: Live | null
  perkHref?: string
  /** Velké žluté „Přihlásit se" přímo v textu — lišta dole na vysokém okně není vidět. */
  cta: { label: string; onClick: () => void; disabled?: boolean }
}) {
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
        <button type="button" className={k.introCta} onClick={cta.onClick} disabled={cta.disabled}>
          <span>{cta.label}</span>
          <span aria-hidden="true">→</span>
        </button>
        {perkHref ? (
          <ChromeLink to={perkHref} className={k.introPerk}>
            {perk} →
          </ChromeLink>
        ) : (
          <p className={k.introPerk}>{perk}</p>
        )}
        {info.gains ? (
          <ul className={k.gains} aria-label="Co si dítě odnese">
            {info.gains.map(([t, d], i) => (
              <li key={t}>
                <i aria-hidden="true">{["✦", "↯", "☺"][i % 3]}</i>
                <b>{t}</b>
                <small>{d}</small>
              </li>
            ))}
          </ul>
        ) : null}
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
        {info.note ? (
          <span className={k.introNote}>
            <small>{info.note[0]}</small>
            {info.note[1]}
          </span>
        ) : null}
        {lf.free ? (
          <span className={k.introStamp}>
            <b>{lf.free}</b>
            {lf.free === 1 ? "volné místo" : lf.free < 5 ? "volná místa" : "volných míst"}
          </span>
        ) : null}
      </figure>
      {info.start ? (
        <ol className={k.introStart} aria-label="Jak začít">
          {info.start.map((x, i) => (
            <li key={x}>
              <i>{String(i + 1).padStart(2, "0")}</i>
              {x}
            </li>
          ))}
        </ol>
      ) : null}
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
