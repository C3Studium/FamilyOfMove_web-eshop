"use client"

import LocalizedClientLink from "@modules/common/components/localized-client-link"
import Sketch from "@modules/common/Sketch"
import type { ReactNode } from "react"

import type { HelpTab } from "../tabs"
import s from "./style.module.scss"

type Attrs = Record<string, string | undefined>

/**
 * Hlavička podstránky nápovědy (prototyp `crumbs` + `.lg-h`): drobečky
 * „Podpora / …", velký nadpis (jednou zazrní), ručně psaný řádek se
 * zvýrazněným koncem a řádek údajů (platnost, kapitoly, čtení).
 */
export default function PageHead({
  tab,
  still,
  title,
  titleId,
  titleEdit,
  marker,
  markerEdit,
  meta = [],
  children,
}: {
  /** Záložka — vybere skicu vedle nadpisu. */
  tab: HelpTab
  /** Kostra: skica stojí hotová, nakreslí se až na stránce. */
  still?: boolean
  title: string
  titleId?: string
  titleEdit?: Attrs
  /** [začátek, zvýrazněný konec] — „rychlé odpovědi," + „žádné kecy". */
  marker?: [string, string]
  markerEdit?: Attrs
  meta?: ReactNode[]
  /** Úvod pod hlavičkou (např. shrnutí dokumentu). */
  children?: ReactNode
}) {
  return (
    <>
      <nav className={s.crumbs} aria-label="Drobečková navigace">
        <LocalizedClientLink href="/podpora">Podpora</LocalizedClientLink>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{title}</span>
      </nav>

      <header className={s.head}>
        <h1 id={titleId} className={s.title} {...titleEdit}>
          {title}
        </h1>
        {marker && (marker[0] || marker[1]) ? (
          <p className={s.marker} {...markerEdit}>
            {marker[0]} {marker[1] ? <b className={s.hl}>{marker[1]}</b> : null}
          </p>
        ) : null}
        <Sketch name={tab} still={still} className={s.sketch} />
        {meta.length || children ? (
          <div className={s.rest}>
            {meta.length ? (
              <div className={s.meta}>
                {meta.map((item, index) => (
                  <span key={index}>{item}</span>
                ))}
              </div>
            ) : null}
            {children}
          </div>
        ) : null}
      </header>
    </>
  )
}
