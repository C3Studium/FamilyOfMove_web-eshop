/*
 * Kroky objednávky (01 Košík → 02 Kontakt → 03 Doručení → 04 Platba → 05 Souhrn).
 * Port pásku `.steps` z prototypu 06-kosik-a-pokladna. Sdílí ho košík (/cart),
 * pokladna (/checkout) a stránky s výsledkem objednávky.
 *
 * Props:
 *   current  — krok, na kterém zákazník je (zvýrazněný, aria-current="step")
 *   links    — volitelné odkazy kroků (jen hotové kroky před `current` se stanou odkazy)
 *   state    — "bad" obarví aktuální krok červeně (zamítnutá / zrušená platba)
 *   lastLabel — popisek 5. kroku na stránkách výsledku („Hotovo", „Čeká na platbu"…)
 *   allDone  — objednávka odeslaná: všech pět kroků hotových (stránka potvrzení)
 *   labels   — přepis popisků kroků (např. ze Studia)
 *   className — doplňková třída kořene (okraje řídí stránka)
 *
 * Server-safe: žádný stav, odkazy přes LocalizedClientLink.
 */
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import s from "./style.module.scss"

export type FomStep = "kosik" | "kontakt" | "doruceni" | "platba" | "souhrn"

export const FOM_STEPS: { key: FomStep; label: string }[] = [
  { key: "kosik", label: "Košík" },
  { key: "kontakt", label: "Kontakt" },
  { key: "doruceni", label: "Doručení" },
  { key: "platba", label: "Platba" },
  { key: "souhrn", label: "Souhrn" },
]

export type FomStepsProps = {
  current: FomStep
  links?: Partial<Record<FomStep, string>>
  state?: "ok" | "bad"
  lastLabel?: string
  /** Objednávka odeslaná: všech pět kroků hotových, žádný aktuální. */
  allDone?: boolean
  labels?: Partial<Record<FomStep, string>>
  className?: string
}

export default function FomSteps({
  current,
  links,
  state = "ok",
  lastLabel,
  allDone = false,
  labels,
  className,
}: FomStepsProps) {
  const cur = allDone ? FOM_STEPS.length : FOM_STEPS.findIndex((step) => step.key === current)

  return (
    <ol
      className={[s.steps, className].filter(Boolean).join(" ")}
      aria-label="Kroky objednávky"
    >
      {FOM_STEPS.map((step, i) => {
        const on = i === cur
        const done = i < cur
        const label =
          step.key === "souhrn" && lastLabel
            ? lastLabel
            : labels?.[step.key] ?? step.label
        const href = done ? links?.[step.key] : undefined
        const cls = [
          s.step,
          on ? s.on : "",
          done ? s.ok : "",
          on && state === "bad" ? s.bad : "",
        ]
          .filter(Boolean)
          .join(" ")

        return (
          <li
            key={step.key}
            className={cls}
            aria-current={on ? "step" : undefined}
          >
            {i > 0 && <i className={s.dash} aria-hidden="true" />}
            <b className={s.num} aria-hidden="true">
              {String(i + 1).padStart(2, "0")}
            </b>
            <span className={s.label}>
              {href ? (
                <LocalizedClientLink href={href} className={s.link}>
                  {label}
                </LocalizedClientLink>
              ) : (
                label
              )}
              {done && <span className={s.sr}> (hotovo)</span>}
            </span>
          </li>
        )
      })}
    </ol>
  )
}
