"use client"

/*
 * Nepřihlášený účet — /account (prototyp #prihlaseni · #registrace · #heslo
 * · #odhlaseno). Obrazovka je v `?v=` (registrace | heslo | odhlaseno),
 * přihlášení je výchozí. Middleware pod /account/… bez přihlášení pouští
 * jen /account, proto dotaz, ne podcesta.
 *
 * Přihlášení, registrace a zapomenuté heslo jdou přes server akce Medusy
 * (`login`, `signup`, `requestPasswordReset`). V předváděcím režimu
 * (NEXT_PUBLIC_DEMO=1, backend přihlášení nezná) formulář přihlásí
 * ukázkový účet — jako prototyp.
 *
 * Studio: věty z bloku `ucet.formular` (prihlaseni.*, registrace.*),
 * výchozí = texty z prototypu.
 */
import { useParams, useRouter } from "next/navigation"
import { useCallback, useRef, useState, useTransition, type ReactNode } from "react"

import { login, requestPasswordReset, signup } from "@lib/data/customer"
import { itemText, type CopyBlock } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { startDemo } from "../actions"
import { LINKS } from "../context"
import shell from "../shell.module.scss"
import type { AuthView } from "../types"
import { Arrow, EDGES, Field, FieldGrid, Hl, Meter, Note, ToBody, Toast, cx, strength, ui } from "../ui"
import { mailOk, useForm } from "../useForm"
import s from "./auth.module.scss"

type Props = {
  view: AuthView
  /** Zpátky do košíku / pokladny po přihlášení (`/cz/cart`, `/cz/checkout`). */
  redirectTo?: string
  /** Předváděcí režim (NEXT_PUBLIC_DEMO=1). */
  demo: boolean
  /** Blok `ucet.formular` ze Studia. */
  copy?: CopyBlock
}

type Ctx = Props & {
  href: (v: AuthView) => string
  toast: (k: string, t: string) => void
  t: (key: string, fallback: string) => string
  ed: (key: string) => Record<string, string | undefined>
}

export default function FomAuth(props: Props) {
  const [toastS, setToastS] = useState({ k: "", t: "", on: false })
  const timer = useRef<number | undefined>(undefined)
  const toast = useCallback((k: string, t: string) => {
    setToastS({ k, t, on: true })
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setToastS((x) => ({ ...x, on: false })), 2600)
  }, [])
  const back = props.redirectTo ? `redirectTo=${encodeURIComponent(props.redirectTo.replace(/^\/[a-z]{2}(?=\/)/, ""))}` : ""
  const href = (v: AuthView) => {
    const q = [v === "prihlaseni" || v === "odhlaseno" ? "" : `v=${v}`, back].filter(Boolean).join("&")
    return `/account${q ? "?" + q : ""}`
  }
  const ctx: Ctx = {
    ...props,
    href,
    toast,
    t: (key, fallback) => itemText(props.copy, key, fallback),
    ed: (key) => editableItem(props.copy, key),
  }

  let page: ReactNode = <LoginForm {...ctx} />
  if (props.view === "registrace") page = <RegisterForm {...ctx} />
  if (props.view === "heslo") page = <ForgotForm {...ctx} />
  if (props.view === "odhlaseno") page = <LoggedOut {...ctx} />

  return (
    <div className={shell.wrap} style={EDGES} data-fom-page="ucet">
      <div key={props.view} className={shell.view}>
        {page}
      </div>
      <ToBody>
        <Toast kicker={toastS.k} text={toastS.t} show={toastS.on} />
      </ToBody>
    </div>
  )
}

const PERKS: [string, string][] = [
  ["Tréninky a omluvenky", "Kdy a kde má kdo trénink, omluva na klik, náhrady."],
  ["Platby do kdy", "Co je zaplacené, co čeká, doklady v PDF."],
  ["Příspěvky pojišťoven", "Potvrzení pro pojišťovnu vystavíš sám."],
  ["Objednávky a tábory", "Merch, přihlášky, dokumenty na jednom místě."],
]

/** Velký dvouřádkový nadpis + fixa + co účet umí, vpravo karta s formulářem. */
function AuthLayout({ title, marker, children }: { title: [string, string]; marker: [string, string]; children: ReactNode }) {
  return (
    <div className={s.auth}>
      <div className={s.side}>
        <h1 className={s.big}>
          <span>
            <span>{title[0]}</span>
          </span>
          <span>
            <span>{title[1]}</span>
          </span>
        </h1>
        <p className={cx(ui.mkr, s.lede)}>
          {marker[0]} <Hl>{marker[1]}</Hl>
        </p>
        <ol className={s.perks}>
          {PERKS.map(([t, d], i) => (
            <li key={t}>
              <b>0{i + 1}</b>
              <span>{t}</span>
              <small>{d}</small>
            </li>
          ))}
        </ol>
        <Note seed={711} kicker="Pro rodiče" className={s.tnote}>
          Jeden účet, víc dětí. Každé má svoje tréninky, platby i potvrzení.
        </Note>
      </div>
      <div className={s.card}>{children}</div>
    </div>
  )
}

function AuthTabs({ current, href }: { current: "prihlaseni" | "registrace"; href: Ctx["href"] }) {
  return (
    <nav className={s.tabs} aria-label="Účet">
      <LocalizedClientLink href={href("prihlaseni")} aria-current={current === "prihlaseni" ? "page" : undefined} scroll={false}>
        Přihlášení
      </LocalizedClientLink>
      <LocalizedClientLink href={href("registrace")} aria-current={current === "registrace" ? "page" : undefined} scroll={false}>
        Registrace
      </LocalizedClientLink>
    </nav>
  )
}

/** Google / Apple — backend je zatím nemá; v ukázce přihlásí ukázkový účet. */
function SsoButtons({ demo, toast }: { demo: boolean; toast: Ctx["toast"] }) {
  const [, start] = useTransition()
  if (!demo) return null
  const pick = (pr: string) => {
    toast("Přihlášení přes " + pr, "V ukázce tě přihlásíme rovnou.")
    start(async () => {
      await startDemo("full")
    })
  }
  return (
    <>
      <div className={s.or}>nebo</div>
      <div className={s.sso}>
        <button type="button" onClick={() => pick("Google")}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path fill="#4285F4" d="M23 12.3c0-.8-.1-1.6-.2-2.3H12v4.4h6.2a5.3 5.3 0 0 1-2.3 3.5v2.9h3.7c2.2-2 3.4-5 3.4-8.5z" />
            <path fill="#34A853" d="M12 23.5c3.1 0 5.7-1 7.6-2.8l-3.7-2.9c-1 .7-2.4 1.1-3.9 1.1-3 0-5.5-2-6.4-4.7H1.8v3A11.5 11.5 0 0 0 12 23.5z" />
            <path fill="#FBBC05" d="M5.6 14.2a6.9 6.9 0 0 1 0-4.4v-3H1.8a11.5 11.5 0 0 0 0 10.4z" />
            <path fill="#EA4335" d="M12 5c1.7 0 3.2.6 4.4 1.7l3.3-3.3A11.5 11.5 0 0 0 1.8 6.8l3.8 3C6.5 7 9 5 12 5z" />
          </svg>
          Google
        </button>
        <button type="button" onClick={() => pick("Apple")}>
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M16.4 12.6c0-2.6 2.1-3.8 2.2-3.9a4.8 4.8 0 0 0-3.8-2c-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.3-.9A4.9 4.9 0 0 0 3.5 9.2c-1.8 3.1-.5 7.6 1.3 10.1.8 1.2 1.8 2.6 3.1 2.6 1.3-.1 1.7-.8 3.3-.8 1.5 0 1.9.8 3.3.8 1.4 0 2.2-1.2 3-2.5a10 10 0 0 0 1.4-2.8 4.4 4.4 0 0 1-2.5-4zM13.9 5c.7-.8 1.2-2 1-3.2-1 .1-2.2.7-3 1.5-.6.7-1.2 1.9-1 3.1 1.1.1 2.3-.6 3-1.4z" />
          </svg>
          Apple
        </button>
      </div>
    </>
  )
}

const isRedirect = (e: unknown) => {
  const d = (e as { digest?: unknown })?.digest
  return typeof d === "string" && d.startsWith("NEXT_REDIRECT")
}

/* ── Přihlášení ───────────────────────────────────────────────────────── */

function LoginForm({ href, redirectTo, demo, toast, t, ed }: Ctx) {
  const router = useRouter()
  const f = useForm({ email: "", password: "", remember: true })
  const [eye, setEye] = useState(false)
  const [busy, start] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const submit = () => {
    if (!f.check({ email: !mailOk(f.v.email), password: f.v.password.length < 6 })) return
    setError(null)
    start(async () => {
      if (demo) {
        await startDemo("full")
        return
      }
      const fd = new FormData()
      fd.set("email", f.v.email.trim())
      fd.set("password", f.v.password)
      if (redirectTo) fd.set("redirect_to", redirectTo)
      try {
        const res = await login(null, fd)
        if (typeof res === "string" && res) {
          setError(res)
          return
        }
        router.refresh()
      } catch (e) {
        if (isRedirect(e)) throw e
        setError("Přihlášení se nepovedlo. Zkus to prosím znovu.")
      }
    })
  }

  return (
    <AuthLayout title={["VÍTEJ", "ZPÁTKY"]} marker={["přihlas se do", "klanu"]}>
      <AuthTabs current="prihlaseni" href={href} />
      <form
        noValidate
        data-testid="login-page"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <Field id="lMail" type="email" label="E-mail" autoComplete="email" placeholder="jana.novakova@email.cz" value={f.v.email} onChange={f.set("email")} invalid={f.err.email} shake={f.shake} error="Zadej platný e-mail." data-testid="email-input" />
        <Field
          id="lPw"
          type={eye ? "text" : "password"}
          label="Heslo"
          autoComplete="current-password"
          placeholder="••••••••"
          value={f.v.password}
          onChange={f.set("password")}
          invalid={f.err.password}
          shake={f.shake}
          error="Heslo má aspoň 6 znaků."
          data-testid="password-input"
          addon={
            <button type="button" onClick={() => setEye((x) => !x)} aria-pressed={eye}>
              {eye ? "Skrýt" : "Ukázat"}
            </button>
          }
        />
        <div className={ui.row}>
          <label className={ui.chk}>
            <input type="checkbox" checked={f.v.remember} onChange={f.set("remember")} />
            <i />
            Zůstat přihlášen(a)
          </label>
          <LocalizedClientLink className={ui.lnk} href={href("heslo")} {...ed("prihlaseni.zapomenute")}>
            {t("prihlaseni.zapomenute", "Zapomenuté heslo?")}
          </LocalizedClientLink>
        </div>
        {error && (
          <p className={ui.formErr} role="alert" data-testid="login-error-message">
            {error}
          </p>
        )}
        <button className={cx(ui.cta, ui.ctaK, ui.ctaW)} type="submit" disabled={busy} data-testid="sign-in-button">
          <span {...ed("prihlaseni.tlacitko")}>{busy ? "Přihlašuji…" : t("prihlaseni.tlacitko", "Přihlásit se")}</span>
          <Arrow />
        </button>
      </form>
      <SsoButtons demo={demo} toast={toast} />
      {demo && (
        <div className={s.demo}>
          <b>Ukázka:</b> vyplň cokoli, nebo
          <button type="button" onClick={() => start(async () => void (await startDemo("full")))}>
            Přihlásit jako Jana
          </button>
        </div>
      )}
      <p className={s.foot}>
        <span {...ed("prihlaseni.bez-uctu")}>{t("prihlaseni.bez-uctu", "Nemáš účet?")}</span>{" "}
        <LocalizedClientLink href={href("registrace")} scroll={false} data-testid="register-button" {...ed("prihlaseni.zalozit")}>
          {t("prihlaseni.zalozit", "Založ si ho")}
        </LocalizedClientLink>{" "}
        — zabere to minutu.
      </p>
    </AuthLayout>
  )
}

/* ── Registrace ───────────────────────────────────────────────────────── */

const HINT = ["Aspoň 8 znaků, číslo a velké písmeno.", "Slabé — přidej číslo nebo velké písmeno.", "Ujde to.", "Dobré heslo.", "Silné heslo 💪"]

function RegisterForm({ href, redirectTo, demo, toast, t, ed }: Ctx) {
  const router = useRouter()
  const { countryCode } = useParams<{ countryCode?: string }>() ?? {}
  const f = useForm({ first: "", last: "", email: "", phone: "", password: "", terms: false, news: true })
  const [eye, setEye] = useState(false)
  const [busy, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const st = strength(f.v.password)

  const submit = () => {
    const ok = f.check({
      first: !f.v.first.trim(),
      last: !f.v.last.trim(),
      email: !mailOk(f.v.email),
      phone: f.v.phone.replace(/\D/g, "").replace(/^420/, "").length !== 9,
      password: st < 2 || f.v.password.length < 8,
      terms: !f.v.terms,
    })
    if (!ok) return
    setError(null)
    start(async () => {
      if (demo) {
        toast("Účet je hotový", `Vítej v klanu, ${f.v.first.trim()}!`)
        await startDemo("new")
        return
      }
      const fd = new FormData()
      fd.set("first_name", f.v.first.trim())
      fd.set("last_name", f.v.last.trim())
      fd.set("email", f.v.email.trim())
      fd.set("phone", f.v.phone.trim())
      fd.set("password", f.v.password)
      fd.set("country_code", countryCode ?? "")
      if (redirectTo) fd.set("redirect_to", redirectTo)
      try {
        const res = await signup(null, fd)
        if (typeof res === "string" && res) {
          setError(res)
          return
        }
        router.refresh()
      } catch (e) {
        if (isRedirect(e)) throw e
        setError("Účet se nepodařilo založit. Zkus to prosím znovu.")
      }
    })
  }

  return (
    <AuthLayout title={["PŘIDEJ", "SE K NÁM"]} marker={["jeden účet pro", "celou rodinu"]}>
      <AuthTabs current="registrace" href={href} />
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <FieldGrid>
          <Field id="rFirst" label="Jméno" autoComplete="given-name" placeholder="Petra" value={f.v.first} onChange={f.set("first")} invalid={f.err.first} shake={f.shake} error="Doplň jméno." />
          <Field id="rLast" label="Příjmení" autoComplete="family-name" placeholder="Svobodová" value={f.v.last} onChange={f.set("last")} invalid={f.err.last} shake={f.shake} error="Doplň příjmení." />
          <Field id="rMail" wide type="email" label="E-mail" autoComplete="email" placeholder="petra@email.cz" value={f.v.email} onChange={f.set("email")} invalid={f.err.email} shake={f.shake} error="Zadej platný e-mail." />
          <Field id="rTel" wide type="tel" label="Telefon" hint="pro trenéry" autoComplete="tel" placeholder="+420" value={f.v.phone} onChange={f.set("phone")} invalid={f.err.phone} shake={f.shake} error="Zadej telefon (9 číslic)." />
        </FieldGrid>
        <Field
          id="rPw"
          type={eye ? "text" : "password"}
          label="Heslo"
          autoComplete="new-password"
          placeholder="aspoň 8 znaků"
          value={f.v.password}
          onChange={f.set("password")}
          invalid={f.err.password}
          shake={f.shake}
          error="Heslo je moc slabé."
          addon={
            <button type="button" onClick={() => setEye((x) => !x)} aria-pressed={eye}>
              {eye ? "Skrýt" : "Ukázat"}
            </button>
          }
          below={
            <>
              <Meter value={f.v.password} />
              <small>{HINT[st]}</small>
            </>
          }
        />
        <label className={cx(ui.chk, f.err.terms && ui.chkErr)} data-invalid={f.err.terms || undefined}>
          <input type="checkbox" checked={f.v.terms} onChange={f.set("terms")} />
          <i />
          <span>
            Souhlasím s <LocalizedClientLink href={LINKS.terms}>podmínkami</LocalizedClientLink> a beru na vědomí{" "}
            <LocalizedClientLink href={LINKS.privacy}>zpracování údajů</LocalizedClientLink>.
          </span>
        </label>
        <label className={ui.chk}>
          <input type="checkbox" checked={f.v.news} onChange={f.set("news")} />
          <i />
          Posílejte mi novinky o táborech a akcích (max. 2× měsíčně).
        </label>
        {error && (
          <p className={ui.formErr} role="alert">
            {error}
          </p>
        )}
        <button className={cx(ui.cta, ui.ctaK, ui.ctaW)} type="submit" disabled={busy}>
          <span {...ed("registrace.tlacitko")}>{busy ? "Zakládám účet…" : t("registrace.tlacitko", "Vytvořit účet")}</span>
          <Arrow />
        </button>
      </form>
      <SsoButtons demo={demo} toast={toast} />
      <p className={s.foot}>
        <span {...ed("registrace.mate-ucet")}>{t("registrace.mate-ucet", "Už účet máš?")}</span>{" "}
        <LocalizedClientLink href={href("prihlaseni")} scroll={false} {...ed("registrace.prihlasit")}>
          {t("registrace.prihlasit", "Přihlas se")}
        </LocalizedClientLink>
        .
      </p>
    </AuthLayout>
  )
}

/* ── Zapomenuté heslo ─────────────────────────────────────────────────── */

function ForgotForm({ href, demo }: Ctx) {
  const f = useForm({ email: "" })
  const [sent, setSent] = useState("")
  const [busy, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const send = (email: string) =>
    start(async () => {
      setError(null)
      if (demo) {
        setSent(email)
        return
      }
      const res = await requestPasswordReset(email).catch(() => "Odkaz se nepodařilo odeslat. Zkus to prosím znovu.")
      if (typeof res === "string" && res) {
        setError(res)
        return
      }
      setSent(email)
    })
  return (
    <AuthLayout title={["NOVÉ", "HESLO"]} marker={["to se stává i", "nejlepším"]}>
      <h2 className={s.title}>Zapomenuté heslo</h2>
      {sent ? (
        <div className={s.sent}>
          <Note seed={721} kicker="Odesláno">
            Mrkni do pošty na {sent}
          </Note>
          <p>
            Nic nepřišlo? Zkontroluj spam, nebo{" "}
            <button type="button" className={ui.lnk} onClick={() => send(sent)} disabled={busy}>
              pošli znovu
            </button>
            .
          </p>
        </div>
      ) : (
        <>
          <p className={ui.sub}>Pošleme ti odkaz, přes který si nastavíš nové. Odkaz platí 30 minut.</p>
          <form
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              if (!f.check({ email: !mailOk(f.v.email) })) return
              send(f.v.email.trim())
            }}
          >
            <Field id="pMail" type="email" label="E-mail k účtu" autoComplete="email" value={f.v.email} onChange={f.set("email")} invalid={f.err.email} shake={f.shake} error="Zadej platný e-mail." />
            {error && (
              <p className={ui.formErr} role="alert">
                {error}
              </p>
            )}
            <button className={cx(ui.cta, ui.ctaK, ui.ctaW)} type="submit" disabled={busy}>
              <span>{busy ? "Posílám…" : "Poslat odkaz"}</span>
              <Arrow />
            </button>
          </form>
        </>
      )}
      <p className={s.foot}>
        <LocalizedClientLink href={href("prihlaseni")} scroll={false}>
          ← Zpět na přihlášení
        </LocalizedClientLink>
      </p>
    </AuthLayout>
  )
}

/* ── Odhlášeno ────────────────────────────────────────────────────────── */

function LoggedOut({ href }: Ctx) {
  return (
    <div className={s.bye}>
      <h1>
        <span>
          <span>ODHLÁ</span>
        </span>
        <span>
          <span>ŠENO</span>
        </span>
      </h1>
      <p className={cx(ui.mkr, s.byeMk)}>
        uvidíme se na <Hl>tréninku</Hl>
      </p>
      <br />
      <Note seed={731} kicker="Hotovo" className={s.byeNote}>
        Na tomhle zařízení už z účtu nic nezůstalo otevřené.
      </Note>
      <div className={s.byeRow}>
        <LocalizedClientLink className={cx(ui.cta, ui.ctaK)} href={href("prihlaseni")}>
          Přihlásit znovu
          <Arrow />
        </LocalizedClientLink>
        <LocalizedClientLink className={ui.lnk} href={LINKS.shop}>
          Do e-shopu
        </LocalizedClientLink>
        <a className={ui.lnk} href={LINKS.camps}>
          Tábory 2027
        </a>
      </div>
    </div>
  )
}
