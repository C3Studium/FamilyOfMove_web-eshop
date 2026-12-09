"use client"

/*
 * Sdílené kousky účtu (prototyp my-account/components/ui): tlačítka, štítky,
 * nadpisy stránek a sekcí, lístky, přepínač, pole formuláře, QR, platební
 * brána, toast a portál do <body>.
 */
import {
  useEffect,
  useState,
  type CSSProperties,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react"
import { createPortal } from "react-dom"

import { edgeMk, rng, tornNote } from "./lib"
import type { Kid } from "./types"
import s from "./ui.module.scss"

export { s as ui }

/** Spojí třídy, prázdné vynechá. */
export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ")

/**
 * Tvary natrženého papíru pro celý účet — CSS proměnné na obalu stránky
 * i na portálu (lístky, čipy, zvýrazňovač, výplň tlačítek).
 */
export const EDGES = {
  ["--chipEdge" as string]: tornNote(8, 5, 3),
  ["--hl" as string]: tornNote(61, 4, 4),
  ["--ctaT" as string]: edgeMk(5),
  ["--ctaR" as string]: edgeMk(9, 4),
} as CSSProperties

/** Překryvy (lístek dítěte, platební brána, toast) jdou do <body>, aby je hlavička nepřekryla. */
export function ToBody({ children }: { children: ReactNode }) {
  const [el, set] = useState<HTMLElement | null>(null)
  useEffect(() => set(document.body), [])
  return el ? createPortal(<div style={EDGES}>{children}</div>, el) : null
}

export const Arrow = () => (
  <svg viewBox="0 0 22 12" aria-hidden="true">
    <path d="M0 6h20M15 1l5 5-5 5" />
  </svg>
)

/** CSS proměnné, které barví prvek podle dítěte (kalendář, pruhy, čipy). */
export const kidVars = (k?: Pick<Kid, "color" | "textColor">): CSSProperties =>
  k
    ? ({ ["--kc" as string]: k.color, ["--kt" as string]: k.textColor } as CSSProperties)
    : ({ ["--kc" as string]: "var(--fom-ink)", ["--kt" as string]: "var(--fom-paper)" } as CSSProperties)
export const nc = (seed: number, amp = 3, n = 6) => ({ ["--nc" as string]: tornNote(seed, amp, n) }) as CSSProperties

type Tone = "" | "w" | "b" | "n" | "y"
const TONE: Record<Tone, string> = { "": "", w: s.pillW, b: s.pillB, n: s.pillN, y: s.pillY }

export function Pill({ tone = "", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={cx(s.pill, TONE[tone])}>{children}</span>
}

export function Hl({ children }: { children: ReactNode }) {
  return <b className={s.hl}>{children}</b>
}

/** Lístek s páskou. */
export function Note({ seed, kicker, children, className, style }: { seed: number; kicker?: string; children: ReactNode; className?: string; style?: CSSProperties }) {
  return (
    <div className={cx(s.note, className)} style={{ ...nc(seed), ...style }}>
      {kicker && <small>{kicker}</small>}
      {children}
    </div>
  )
}

export function PageHead({ title, marker, actions }: { title: string; marker?: ReactNode; actions?: ReactNode }) {
  return (
    <header className={s.phead}>
      <h1>{title}</h1>
      {marker && <p className={s.mkr}>{marker}</p>}
      {actions && <div className={s.acts}>{actions}</div>}
    </header>
  )
}

export function SectionHead({ n, title, note, end }: { n: number; title: string; note?: ReactNode; end?: ReactNode }) {
  return (
    <div className={s.sh}>
      <i>{String(n).padStart(2, "0")}</i>
      <h2>{title}</h2>
      {note && <small>{note}</small>}
      {end && <span className={s.end}>{end}</span>}
    </div>
  )
}

export function Empty({ seed, kicker, text, children }: { seed: number; kicker: string; text: ReactNode; children?: ReactNode }) {
  return (
    <section className={s.empty}>
      <Note seed={seed} kicker={kicker}>
        {text}
      </Note>
      {children && <div className={cx(s.row, s.emptyRow)}>{children}</div>}
    </section>
  )
}

export function Switch({ title, desc, checked, onChange }: { title: string; desc?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className={s.sw}>
      <span>
        <b>{title}</b>
        {desc && <small>{desc}</small>}
      </span>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <i />
    </label>
  )
}

export function KidFace({ kid, size }: { kid: Kid; size?: number }) {
  return (
    <span
      className={s.kface}
      style={{ ...kidVars(kid), ...nc(900 + kid.first.charCodeAt(0), 3, 4), ...(size ? { width: size, height: size * 1.16 } : {}) }}
    >
      <span style={size ? { fontSize: size * 0.56 } : undefined}>{kid.first[0]}</span>
    </span>
  )
}

export function KidChip({ kid }: { kid: Kid }) {
  return (
    <i className={s.chip} style={{ ...kidVars(kid), ...nc(950 + kid.first.charCodeAt(0), 3, 4) }}>
      {kid.first[0]}
    </i>
  )
}

/** Síla hesla 0–4. */
export const strength = (v: string) =>
  !v ? 0 : [v.length >= 8, /\d/.test(v), /[A-ZÁ-Ž]/.test(v), v.length >= 12 || /[^\w]/.test(v)].filter(Boolean).length

export function Meter({ value }: { value: string }) {
  return (
    <div className={s.meter} data-s={strength(value)} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </div>
  )
}

/* ── Pole formuláře ───────────────────────────────────────────────────── */

type FieldProps = InputHTMLAttributes<HTMLInputElement> & {
  id: string
  label: ReactNode
  hint?: string
  error?: string
  invalid?: boolean
  shake?: number
  wide?: boolean
  multiline?: boolean
  /** Vykreslí <select> s těmito možnostmi. */
  options?: { value: string; label: string }[]
  /** Obsah pod polem (síla hesla…). */
  below?: ReactNode
  /** Prvek u pravého okraje pole (Ukázat heslo). */
  addon?: ReactNode
}

/** Popisek + pole / textarea / select + chyba. `invalid` = červeně; změna `shake` zatřese znovu. */
export function Field({ id, label, hint, error, invalid, shake = 0, wide, multiline, options, below, addon, className, ...rest }: FieldProps) {
  const control = multiline ? (
    <textarea id={id} {...(rest as unknown as TextareaHTMLAttributes<HTMLTextAreaElement>)} />
  ) : options ? (
    <select id={id} aria-invalid={invalid || undefined} {...(rest as unknown as SelectHTMLAttributes<HTMLSelectElement>)}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  ) : (
    <input id={id} aria-invalid={invalid || undefined} {...rest} />
  )
  return (
    <div
      className={cx(s.fd, wide && s.fdW, invalid && s.fdErr, className)}
      data-s={invalid ? shake % 2 : undefined}
      data-invalid={invalid || undefined}
    >
      <label htmlFor={id}>
        {label}
        {hint && <em>{hint}</em>}
      </label>
      {addon ? (
        <div className={s.addon}>
          {control}
          {addon}
        </div>
      ) : (
        control
      )}
      {below}
      {invalid && error && <span className={s.em}>{error}</span>}
    </div>
  )
}

export function FieldGrid({ children }: { children: ReactNode }) {
  return <div className={s.fs}>{children}</div>
}

/* ── QR platba ────────────────────────────────────────────────────────── */

/**
 * ZÁSTUPNÝ QR (náhodné moduly + rohové čtverce). V provozu vykreslit
 * skutečnou „QR Platbu" (SPD): `SPD*1.0*ACC:CZ…*AM:…*CC:CZK*X-VS:…`.
 */
export function QrCode({ seed, className }: { seed: number; className?: string }) {
  const r = rng(seed)
  const n = 25
  const cells: [number, number][] = []
  const finder = (x: number, y: number) =>
    [
      [0, 0],
      [n - 7, 0],
      [0, n - 7],
    ].some(([a, b]) => x >= a && x < a + 7 && y >= b && y < b + 7)
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!finder(x, y) && r() < 0.47) cells.push([x, y])
  const F = ({ a, b }: { a: number; b: number }) => (
    <>
      <rect x={a} y={b} width="7" height="7" />
      <rect x={a + 1} y={b + 1} width="5" height="5" fill="var(--fom-card)" />
      <rect x={a + 2} y={b + 2} width="3" height="3" />
    </>
  )
  return (
    <svg className={cx(s.qr, className)} viewBox={`-2 -2 ${n + 4} ${n + 4}`} role="img" aria-label="QR platba (ukázka)">
      <rect x="-2" y="-2" width={n + 4} height={n + 4} fill="var(--fom-card)" />
      <g fill="var(--fom-ink)">
        {cells.map(([x, y]) => (
          <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" />
        ))}
        <F a={0} b={0} />
        <F a={n - 7} b={0} />
        <F a={0} b={n - 7} />
      </g>
    </svg>
  )
}

/* ── Překryvy ─────────────────────────────────────────────────────────── */

/** Lístek „Platební brána" s běžícím pruhem, než se platba potvrdí. */
export function PayingOverlay({ show, message }: { show: boolean; message: string }) {
  return (
    <div className={cx(s.paying, show && s.payingOn)} role="status" aria-live="polite" aria-hidden={!show}>
      <div className={s.payNote} style={nc(301)}>
        <small>Platební brána</small>
        <span>{message}</span>
        <div className={s.bar}>
          <i />
        </div>
      </div>
    </div>
  )
}

export function Toast({ kicker, text, show }: { kicker: string; text: string; show: boolean }) {
  return (
    <div className={cx(s.toast, show && s.toastOn)} role="status" aria-live="polite">
      {kicker && <b>{kicker}</b>}
      <span>{text}</span>
    </div>
  )
}
