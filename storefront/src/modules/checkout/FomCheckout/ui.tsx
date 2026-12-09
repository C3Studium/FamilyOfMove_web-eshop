"use client"

import { editable } from "@c3studium/valecms/edit"
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

import { itemFieldPath, itemText, type CopyBlock } from "@lib/util/site-copy"

import { DEFAULTS, type CopyKey } from "./copy"
import s from "./style.module.scss"

/* ── Texty ze Studia ─────────────────────────────────────────────────── */

/** Text položky bloku + atributy editace (jen když cesta v bloku existuje). */
export const copyText = (block: CopyBlock | undefined, label: CopyKey) => {
  const path = itemFieldPath(block, label)
  return {
    text: itemText(block, label, DEFAULTS[label]),
    attrs: path ? editable(block, path) : {},
  }
}

/* ── Hlavní akce kroku ───────────────────────────────────────────────────
 *
 * Prototyp má na kroku dvě tlačítka se stejnou akcí: dole pod formulářem
 * (`.stepnav`) a velké v souhrnu vpravo (`.go`), na telefonu ještě spodní
 * lištu. Krok svou akci zaregistruje a všechna tři místa ji jen zobrazí —
 * jeden zdroj pravdy pro popisek, zamčení i to, co se po kliknutí stane.
 * `form` = tlačítko odesílá formulář kroku (atribut `form`, funguje i mimo něj).
 */
export type StepAction = {
  label: string
  onAction?: () => void
  form?: string
  disabled?: boolean
  busy?: boolean
  testId?: string
}

type ActionContextValue = {
  action: StepAction | null
  setAction: (action: StepAction | null) => void
}

const ActionContext = createContext<ActionContextValue>({
  action: null,
  setAction: () => {},
})

export function StepActionProvider({ children }: { children: ReactNode }) {
  const [action, setAction] = useState<StepAction | null>(null)
  const value = useMemo(() => ({ action, setAction }), [action])
  return <ActionContext.Provider value={value}>{children}</ActionContext.Provider>
}

export const useCurrentAction = () => useContext(ActionContext).action

/** Krok zaregistruje svou hlavní akci (handler se drží v refu — vždy čerstvý). */
export function useStepAction(action: StepAction | null) {
  const { setAction } = useContext(ActionContext)
  const handler = useRef(action?.onAction)
  handler.current = action?.onAction
  const run = useCallback(() => handler.current?.(), [])
  const key = action
    ? [action.label, action.form, action.disabled, action.busy, action.testId, Boolean(action.onAction)].join("|")
    : ""

  useEffect(() => {
    setAction(action ? { ...action, onAction: action.onAction ? run : undefined } : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, setAction, run])

  useEffect(() => () => setAction(null), [setAction])
}

/** Hlavička kroku (`.sh` + `.sub2` prototypu): číslo na kyselém štítku, nadpis, věta. */
export function StepHead({
  num,
  title,
  aside,
  lead,
  children,
  titleId,
}: {
  num: string
  title: ReactNode
  /** Vpravo v hlavičce — „Přihlásit se", „Změnit"… */
  aside?: ReactNode
  /** Tučná ručně psaná část věty pod nadpisem. */
  lead?: ReactNode
  /** Zbytek věty pod nadpisem. */
  children?: ReactNode
  titleId?: string
}) {
  return (
    <>
      <div className={s.sh}>
        <i aria-hidden="true">{num}</i>
        <h2 id={titleId}>{title}</h2>
        {aside ? <div className={s.shAside}>{aside}</div> : null}
      </div>
      {lead || children ? (
        <p className={s.sub2}>
          {lead ? <b>{lead}</b> : null} {children}
        </p>
      ) : null}
    </>
  )
}

export const Arrow =({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 22 12" aria-hidden="true">
    <path d="M0 6h20M15 1l5 5-5 5" />
  </svg>
)

/** Tlačítko hlavní akce kroku (`.cta.go` prototypu). */
export function ActionButton({
  className,
  compact = false,
  labelOverride,
  onOverride,
  primary = false,
}: {
  className?: string
  /** Hlavní výskyt (pod formulářem) — jen ten nese `data-testid`. */
  primary?: boolean
  /** Spodní lišta telefonu — krátké žluté tlačítko. */
  compact?: boolean
  labelOverride?: string
  /** Místo akce kroku jen tohle (např. sjet k tlačítku objednávky). */
  onOverride?: () => void
}) {
  const action = useCurrentAction()
  if (!action && !onOverride) return null
  const label = labelOverride ?? action?.label ?? ""
  const submit = !onOverride && Boolean(action?.form)

  return (
    <button
      type={submit ? "submit" : "button"}
      form={submit ? action?.form : undefined}
      className={[compact ? s.mGo : s.go, className].filter(Boolean).join(" ")}
      onClick={onOverride ?? (submit ? undefined : action?.onAction)}
      disabled={onOverride ? false : action?.disabled || action?.busy}
      aria-busy={action?.busy || undefined}
      data-testid={primary ? action?.testId : undefined}
    >
      <span>{label}</span>
      {!compact && <Arrow />}
    </button>
  )
}
