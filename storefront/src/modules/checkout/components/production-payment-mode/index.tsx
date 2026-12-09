"use client"

import { useEffect, useId, useRef, useState, useTransition } from "react"

import { convertToLocale } from "@lib/util/money"
import type {
  ProductionPaymentMode,
  ProductionPaymentModeKind,
} from "@lib/util/made-to-order"

import styles from "./style.module.scss"
import { palette } from "styles/palette.generated"
import { useTexty } from "@lib/context/texty"

type Props = {
  initial: ProductionPaymentMode
  /** Persists the choice on the cart; returns the backend's updated figures. */
  onSelect: (
    mode: ProductionPaymentModeKind,
    amount?: number
  ) => Promise<ProductionPaymentMode | null>
  /** The cart shows this as a heads-up; checkout shows it as the decision. */
  variant?: "cart" | "checkout"
}

/**
 * How much of a commissioned piece to pay now.
 *
 * There is deliberately no "pay later": the floor is the deposit the owner set per product,
 * because she buys materials before she starts. Above that line the customer is free — half,
 * three quarters, all of it — so the control is a slider between her minimum and the full
 * amount, not two buttons.
 *
 * Every figure comes from the API and the slider is only a courtesy: the route re-clamps the
 * amount against the basket as it stands when payment is prepared. The checkout does no
 * arithmetic of its own, because two implementations of the same sum drift and the number the
 * customer reads has to be the number they are charged.
 */
export default function ProductionPaymentModeChoice({
  initial,
  onSelect,
  variant = "checkout",
}: Props) {
  /* Věty z administrace (Právní věci a texty → Texty obchodu). */
  const texty = useTexty()
  const [state, setState] = useState(initial)
  const [isPending, startTransition] = useTransition()
  const [saveError, setSaveError] = useState(false)
  const bounds = state.custom
  // Tracks the handle while dragging; the cart is only told once the drag ends.
  const [draft, setDraft] = useState<number>(bounds?.amount ?? 0)
  /* What is in the number field while the customer types. `null` means "mirror the slider".
     Kept as a string and clamped only on commit — clamping per keystroke made digit-by-digit
     entry impossible (the price filter learned the same lesson). */
  const [typed, setTyped] = useState<string | null>(null)
  const commitTimer = useRef<number | undefined>(undefined)
  /* A slide followed by an immediate navigation used to lose the last 400 ms —
     the unmount cleanup flushes the pending commit through these refs. */
  const pendingAmount = useRef<number | null>(null)
  const commitRef = useRef<(amount: number) => void>(() => {})
  const sliderId = useId()

  // The basket can change under it — a line added elsewhere moves the floor.
  useEffect(() => {
    setState(initial)
    if (initial.custom) setDraft(initial.custom.amount)
  }, [initial])

  useEffect(
    () => () => {
      if (commitTimer.current) {
        window.clearTimeout(commitTimer.current)
        // Flush a slide the debounce never got to send — otherwise the cart
        // keeps the PREVIOUS amount and that is what the customer pays.
        if (pendingAmount.current !== null) {
          commitRef.current(pendingAmount.current)
        }
      }
    },
    []
  )

  if (!state.has_made_to_order || !bounds) {
    return null
  }

  const currency_code = state.currency_code ?? "czk"
  const money = (amount: number) => convertToLocale({ amount, currency_code })

  /*
   * Panel se ptá na ZAKÁZKU, ne na košík (31. 10. 2026).
   *
   * Uvnitř (a na serveru) je `draft` pořád částka k úhradě CELKEM — tak ji
   * pokladna účtuje a tak se ukládá do košíku. Zákazníkovi se ale ukazují
   * čísla jen za zakázku: u míchaného košíku stálo u zakázky za 4 300
   * „nejméně 3 295", protože v tom bylo 2 220 za ostatní zboží, a vypadalo
   * to jako nesmyslně vysoká záloha. Běžné zboží a poštovné se sečtou až
   * v celkové částce.
   *
   * `alwaysNow` je právě ten zbytek. Starší backend ho neposílá → nula a
   * panel ukazuje částky za celý košík jako dřív.
   */
  const alwaysNow = Math.max(0, state.production_only?.always_now ?? 0)
  /** Částka k úhradě → částka za zakázku (co se ukazuje). */
  const zaZakazku = (chargeNow: number) => Math.max(0, chargeNow - alwaysNow)
  /** A zpátky — co se zapíše do košíku a účtuje. */
  const kUhrade = (commissionOnly: number) => commissionOnly + alwaysNow

  const span = Math.max(0, bounds.maximum - bounds.minimum)
  const outstanding = Math.max(0, state.full_amount - draft)
  const atFloor = draft <= bounds.minimum
  const atCeiling = draft >= bounds.maximum

  const commit = (amount: number) => {
    // The ends are their own modes so the cart records the intent, not just a number that
    // happens to sit on the boundary today.
    const mode: ProductionPaymentModeKind =
      amount >= bounds.maximum && state.can_pay_full
        ? "full"
        : amount <= bounds.minimum
        ? "deposit"
        : "custom"

    pendingAmount.current = null
    startTransition(async () => {
      const updated = await onSelect(mode, amount)
      if (updated) {
        setSaveError(false)
        setState(updated)
        if (updated.custom) setDraft(updated.custom.amount)
      } else {
        // A rejected save must not leave the slider quietly showing a number
        // the server never accepted.
        setSaveError(true)
      }
    })
  }
  commitRef.current = commit

  const onSlide = (next: number) => {
    setTyped(null)
    setDraft(next)
    pendingAmount.current = next
    if (commitTimer.current) window.clearTimeout(commitTimer.current)
    commitTimer.current = window.setTimeout(() => commit(next), 400)
  }

  const jump = (amount: number) => {
    if (commitTimer.current) window.clearTimeout(commitTimer.current)
    setTyped(null)
    setDraft(amount)
    commit(amount)
  }

  /** The typed amount, clamped to the bounds only now that the customer is done typing. */
  const commitTyped = () => {
    if (typed === null) return
    const parsed = Math.round(Number(typed.replace(/\s+/g, "")))
    setTyped(null)
    if (!typed.trim() || Number.isNaN(parsed)) return
    /* Napsané číslo je za zakázku; meze jsou k úhradě celkem. */
    jump(Math.min(bounds.maximum, Math.max(bounds.minimum, kUhrade(parsed))))
  }

  /**
   * Psaní do pole se ukládá SAMO — po krátké pauze (jako posuvník), ne až na
   * blur/Enter. Majitelka hlásila, že ručně zadaná částka se „nepotvrdila":
   * commit byl jen na opuštění pole. Clamping až tady, ne při každém stisku,
   * aby šlo číslo napsat po číslicích. pendingAmount drží flush při odchodu.
   */
  const onTypeExact = (raw: string) => {
    const cleaned = raw.replace(/[^\d\s]/g, "")
    setTyped(cleaned)
    if (commitTimer.current) window.clearTimeout(commitTimer.current)
    const parsed = Math.round(Number(cleaned.replace(/\s+/g, "")))
    if (!cleaned.trim() || Number.isNaN(parsed)) {
      pendingAmount.current = null
      return
    }
    const clamped = Math.min(
      bounds.maximum,
      Math.max(bounds.minimum, kUhrade(parsed))
    )
    pendingAmount.current = clamped
    commitTimer.current = window.setTimeout(() => {
      setTyped(null)
      setDraft(clamped)
      commit(clamped)
    }, 650)
  }

  return (
    <section
      className={variant === "cart" ? styles.rootCart : styles.root}
      aria-busy={isPending || undefined}
      data-testid="production-payment-mode"
    >
      <header className={styles.header}>
        <p className={styles.eyebrow}>Zakázková výroba</p>
        <h3 className={styles.heading} id={`${sliderId}-label`}>
          Kolik chcete zaplatit teď?
        </h3>
        <p className={styles.lede}>
          Zakázku můžete zaplatit zálohou, nebo rovnou celou.
        </p>
      </header>

      {saveError && (
        <p className={styles.exactHint} role="alert" style={saveErrorStyle}>
          Částku se nepodařilo uložit — zkuste to prosím znovu.
        </p>
      )}

      {/*
        Dvě velké volby (14. 11. 2026, vývojář: „zjednodušit platbu zakázky").
        Dřív posuvník, tři předvolby a pole pro částku — čtyři způsoby, jak
        nastavit jedno číslo. Teď záloha, nebo všechno, a u každé věta, co to
        znamená. Libovolná částka zůstává pod „Chci zaplatit jinou částku".
      */}
      <div className={styles.choices} role="radiogroup" aria-labelledby={`${sliderId}-label`}>
        <button
          type="button"
          role="radio"
          aria-checked={atFloor}
          className={atFloor ? styles.choiceActive : styles.choice}
          onClick={() => jump(bounds.minimum)}
          disabled={isPending}
          data-testid="production-preset-deposit"
        >
          <span className={styles.choiceTitle}>
            Zaplatit zálohu <strong>{money(zaZakazku(bounds.minimum))}</strong>
          </span>
          <span className={styles.choiceNote}>
            Zbytek {money(Math.max(0, state.full_amount - bounds.minimum))} doplatíte, až
            bude zakázka hotová.
          </span>
        </button>
        {state.can_pay_full && span > 0 && (
          <button
            type="button"
            role="radio"
            aria-checked={atCeiling}
            className={atCeiling ? styles.choiceActive : styles.choice}
            onClick={() => jump(bounds.maximum)}
            disabled={isPending}
            data-testid="production-preset-full"
          >
            <span className={styles.choiceTitle}>
              Zaplatit celou částku <strong>{money(zaZakazku(bounds.maximum))}</strong>
            </span>
            <span className={styles.choiceNote}>Pak už nic nedoplácíte.</span>
          </button>
        )}
      </div>

      {alwaysNow > 0 && (
        <p className={styles.nowTotal}>
          S balným a ostatním zbožím teď zaplatíte {money(draft)}.
        </p>
      )}

      {span > 0 && (
      <details className={styles.other} open={!atFloor && !atCeiling}>
        <summary>Chci zaplatit jinou částku</summary>

      <output className={styles.amount} htmlFor={sliderId}>
        <strong data-testid="production-payment-amount">
          {money(zaZakazku(draft))}
        </strong>
        <span>
          {outstanding > 0
            ? `zbývá ${money(outstanding)} — doplatíte, až bude hotovo`
            : texty["checkout.production_payment_mode_1"]}
        </span>
        {/* Částky výš jsou jen za zakázku; balné a běžné zboží jdou k úhradě
            hned. Bez téhle věty souhrn říkal 1 125 a panel 1 075 (13. 11. 2026). */}
      </output>

      <input
        id={sliderId}
        className={styles.slider}
        type="range"
        min={bounds.minimum}
        max={bounds.maximum}
        step={1}
        value={draft}
        disabled={isPending || span === 0}
        /* Posuvník počítá v částce K ÚHRADĚ (běžné zboží se platí vždy celé),
           ale ukazuje se ZA ZAKÁZKU — ať čtečka hlásí hodnotu i meze v jednom
           základu, jako je vidí oko (věta výš, škála níž, ruční pole). */
        aria-valuemin={zaZakazku(bounds.minimum)}
        aria-valuemax={zaZakazku(bounds.maximum)}
        aria-labelledby={`${sliderId}-label`}
        aria-valuetext={money(zaZakazku(draft))}
        onChange={(event) => onSlide(Number(event.target.value))}
        data-testid="production-payment-slider"
      />

      <div className={styles.scale} aria-hidden="true">
        <span>{money(zaZakazku(bounds.minimum))}</span>
        <span>{money(zaZakazku(bounds.maximum))}</span>
      </div>

      {/* Ruční částka (předvolby záloha/vše jsou nahoře jako velké volby). */}
      <div className={styles.controls}>
        <div className={styles.exactField}>
          <span className={styles.exactPrefix} aria-hidden="true">
            nebo
          </span>
          <input
            id={`${sliderId}-exact`}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={typed ?? String(zaZakazku(draft))}
            disabled={isPending || span === 0}
            onChange={(event) => onTypeExact(event.target.value)}
            onBlur={commitTyped}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                commitTyped()
              }
            }}
            aria-label={`Přesná částka za zakázku — mezi ${money(
              zaZakazku(bounds.minimum)
            )} a ${money(zaZakazku(bounds.maximum))}`}
            data-testid="production-payment-input"
          />
          <span aria-hidden="true">
            {currency_code === "czk" ? "Kč" : currency_code.toUpperCase()}
          </span>
        </div>
      </div>
      </details>
      )}
    </section>
  )
}

/* Hoisted: static style object, no re-allocation per render. */
const saveErrorStyle = { color: palette.stateError, opacity: 1 }
