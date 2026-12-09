/*
 * Stavební kousky stránek výsledku (prototyp `.done2`): stránka s kroky,
 * nadpis s „ručně psanou" větou a lístkem s číslem, rekapitulace, další
 * kroky, tipy, řada tlačítek. Bez stavu a hooků — skládají je serverové
 * i klientské komponenty; texty (a anotace pro Studio) dostávají hotové.
 */
import type { ReactNode } from "react"

import FomSteps from "@modules/checkout/FomSteps"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import s from "./style.module.scss"

type Attrs = Record<string, string | undefined>

export const Arrow = () => (
  <svg viewBox="0 0 22 12" aria-hidden="true">
    <path d="M0 6h20M15 1l5 5-5 5" />
  </svg>
)

/** Stránka výsledku: kroky objednávky nahoře, obsah pod nimi. */
export function ResultPage({
  outcome,
  lastLabel,
  children,
  testId,
}: {
  /** ok = objednávka odeslaná (všechny kroky hotové), bad = 5. krok červeně. */
  outcome: "ok" | "bad"
  lastLabel: string
  children: ReactNode
  testId?: string
}) {
  return (
    <div className={s.page} data-fom-page="objednavka" data-testid={testId}>
      <FomSteps
        current="souhrn"
        allDone={outcome === "ok"}
        state={outcome === "bad" ? "bad" : "ok"}
        lastLabel={lastLabel}
        links={outcome === "bad" ? { kosik: "/cart" } : undefined}
      />
      {children}
    </div>
  )
}

/** Velký nadpis, věta fixou se zvýrazněným slovem a lístek s páskou. */
export function Hero({
  tone = "ok",
  title,
  titleAttrs,
  mark,
  stamp,
  children,
}: {
  tone?: "ok" | "bad"
  title: ReactNode
  titleAttrs?: Attrs
  /** Věta fixou: [před, zvýrazněné, za] + anotace jednotlivých částí. */
  mark?: { before?: ReactNode; hl: ReactNode; after?: ReactNode; beforeAttrs?: Attrs; hlAttrs?: Attrs }
  stamp?: { small: ReactNode; text: ReactNode; smallAttrs?: Attrs; textAttrs?: Attrs; testId?: string }
  children?: ReactNode
}) {
  return (
    <div className={s.done} data-tone={tone}>
      <h1 className={s.h1}>
        <span className={s.ln2}>
          <span {...titleAttrs}>{title}</span>
        </span>
      </h1>
      {mark && (
        <p className={s.mk}>
          {mark.before ? (
            <>
              <span {...mark.beforeAttrs}>{mark.before}</span>{" "}
            </>
          ) : null}
          <b {...mark.hlAttrs}>{mark.hl}</b>
          {mark.after}
        </p>
      )}
      {stamp && (
        <div>
          <div className={s.ono} data-testid={stamp.testId}>
            <small {...stamp.smallAttrs}>{stamp.small}</small>
            <span {...stamp.textAttrs}>{stamp.text}</span>
          </div>
        </div>
      )}
      {children}
    </div>
  )
}

/** Rekapitulace (prototyp `.recap`): čtyři políčka údajů. */
export function Recap({
  cells,
}: {
  cells: { label: ReactNode; value: ReactNode; big?: boolean; testId?: string }[]
}) {
  return (
    <dl className={s.recap}>
      {cells.map((cell, i) => (
        <div key={i}>
          <dt>{cell.label}</dt>
          <dd className={cell.big ? s.big : undefined} data-testid={cell.testId}>
            {cell.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** Co bude dál (prototyp `.next`): tři kroky, první probíhá. */
export function Next({
  steps,
  label = "Co bude dál",
}: {
  steps: { title: ReactNode; text: ReactNode; titleAttrs?: Attrs; textAttrs?: Attrs }[]
  label?: string
}) {
  return (
    <ol className={s.next} aria-label={label}>
      {steps.map((step, i) => (
        <li key={i} data-on={i === 0 || undefined}>
          <b aria-hidden="true">{String(i + 1).padStart(2, "0")}</b>
          <span {...step.titleAttrs}>{step.title}</span>
          <small {...step.textAttrs}>{step.text}</small>
        </li>
      ))}
    </ol>
  )
}

/** Tipy po neúspěšné platbě (prototyp `.tips`). */
export function Tips({
  intro,
  introAttrs,
  tips,
}: {
  intro: ReactNode
  introAttrs?: Attrs
  tips: { title: ReactNode; text: ReactNode; titleAttrs?: Attrs; textAttrs?: Attrs }[]
}) {
  return (
    <>
      <p className={s.lead2} {...introAttrs}>
        {intro}
      </p>
      <ul className={s.tips}>
        {tips.map((tip, i) => (
          <li key={i}>
            <b {...tip.titleAttrs}>{tip.title}</b>
            <span {...tip.textAttrs}>{tip.text}</span>
          </li>
        ))}
      </ul>
    </>
  )
}

export function Lead({ children, attrs, testId }: { children: ReactNode; attrs?: Attrs; testId?: string }) {
  return (
    <p className={s.lead2} data-testid={testId} {...attrs}>
      {children}
    </p>
  )
}

/** Řada akcí (prototyp `.row3`): hlavní tlačítko + odkazy se žlutou linkou. */
export function Actions({
  primary,
  links = [],
}: {
  primary?: { href: string; label: ReactNode; attrs?: Attrs; testId?: string }
  links?: { href: string; label: ReactNode; attrs?: Attrs }[]
}) {
  return (
    <div className={s.row3}>
      {primary && (
        <LocalizedClientLink href={primary.href} className={s.cta} data-testid={primary.testId}>
          <span {...primary.attrs}>{primary.label}</span>
          <Arrow />
        </LocalizedClientLink>
      )}
      {links.map((link, i) => (
        <LocalizedClientLink key={i} href={link.href} className={s.link}>
          <span {...link.attrs}>{link.label}</span>
        </LocalizedClientLink>
      ))}
    </div>
  )
}
