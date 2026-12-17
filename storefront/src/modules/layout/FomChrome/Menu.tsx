"use client"

import { useEffect, useLayoutEffect, useRef, useState } from "react"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { editable } from "@c3studium/valecms/edit"

import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { NAV, SOCIALS_FALLBACK } from "./copy"
import { useFocusTrap } from "./hooks"
import type { Panel } from "./types"

import s from "./style.module.scss"
import m from "./menu.module.scss"

/**
 * Stejné položky jako odkazy v hlavičce (klient 3. 12. 2026): Aktivity a O nás
 * otvírají okna chromu, zbytek jsou stránky. Galerie a FAQ v menu nejsou —
 * FAQ má lištu dole.
 */
const BIG: ({ n: string; label: keyof typeof NAV; testId?: string } & (
  | { panel: Panel }
  | { to: string }
))[] = [
  { n: "01", label: "menu.aktivity", panel: "quick" },
  { n: "02", label: "menu.o-nas", panel: "about" },
  { n: "03", label: "menu.aktuality", to: "/aktuality" },
  { n: "04", label: "menu.e-shop", to: "/store", testId: "store-link" },
  { n: "05", label: "menu.kontakt", to: "/podpora" },
]

/** Menu přes celou obrazovku (prototyp `#chMenu`). */
export default function Menu() {
  useEditRerender()
  const { data, open, hide, show } = useChrome()
  const nav = data.blocks.nav
  const t = (label: keyof typeof NAV) => itemText(nav, label, NAV[label] as string)
  const ref = useRef<HTMLDivElement>(null)
  const isOpen = open === "menu"
  useFocusTrap(ref, isOpen)

  /* Zavírání = otevření pozpátku (klient 17. 12. 2026): menu zůstane vykreslené,
     dokud nedoběhne odjezd (`data-closing`), pak teprve `hidden`. */
  const [shown, setShown] = useState(isOpen)
  if (isOpen && !shown) setShown(true)
  const closing = shown && !isOpen
  useEffect(() => {
    if (closing && window.matchMedia("(prefers-reduced-motion: reduce)").matches) setShown(false)
  }, [closing])

  /* Křížek = burger z hlavičky, který se přetočí do ✕ — leží přesně na jeho místě. */
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    if (!isOpen) return
    const burger = document.querySelector<HTMLElement>('[data-testid="nav-menu-button"]')
    const box = burger?.offsetParent ? burger.getBoundingClientRect() : null
    setAnchor(box && box.width ? { left: box.left, top: box.top } : null)
  }, [isOpen])

  return (
    <div
      ref={ref}
      id="fom-menu"
      className={`${m.full} ${m.menu}`}
      role="dialog"
      aria-modal="true"
      aria-label={t("menu.nadpis")}
      hidden={!shown}
      inert={closing || undefined}
      data-closing={closing || undefined}
      onAnimationEnd={(event) => {
        if (closing && event.target === event.currentTarget) setShown(false)
      }}
      data-testid="nav-menu-popup"
      data-lenis-prevent
    >
      <div className={m.inner}>
        <div className={s.top}>
          <span className={s.k} {...editableItem(nav, "menu.nadpis")}>
            {t("menu.nadpis")}
          </span>
          <button
            type="button"
            className={m.close}
            aria-label="Zavřít"
            data-testid="close-menu-button"
            data-anchored={anchor ? true : undefined}
            style={anchor ? { left: anchor.left, top: anchor.top } : undefined}
            onClick={() => hide()}
          >
            <i />
            <i />
            <i />
          </button>
        </div>

        <nav className={m.big} aria-label="Hlavní menu">
          {BIG.map((link) =>
            "panel" in link ? (
              <button
                key={link.label}
                type="button"
                aria-haspopup="dialog"
                aria-controls={`fom-${link.panel}`}
                onClick={() =>
                  // Fokus se po zavření okna vrátí na burger (menu se zavře).
                  show(link.panel, document.querySelector<HTMLElement>('[aria-controls="fom-menu"]'))
                }
              >
                <b aria-hidden="true">{link.n}</b>
                <span {...editableItem(nav, link.label)}>{t(link.label)}</span>
              </button>
            ) : (
              <ChromeLink key={link.label} to={link.to} data-testid={link.testId}>
                <b aria-hidden="true">{link.n}</b>
                <span {...editableItem(nav, link.label)}>{t(link.label)}</span>
              </ChromeLink>
            )
          )}
        </nav>

        <div className={m.memo}>
          <small {...editableItem(nav, "poznamka.stitek")}>{t("poznamka.stitek")}</small>
          <span {...editableItem(nav, "poznamka")}>{t("poznamka")}</span>{" "}
          <ChromeLink to="#aktivity" {...editableItem(nav, "poznamka.odkaz")}>
            {t("poznamka.odkaz")}
          </ChromeLink>
        </div>

        <div className={m.foot}>
          <ChromeLink to="/account" className={s.btnInk} {...editableItem(nav, "menu.ucet")}>
            {t("menu.ucet")}
          </ChromeLink>
          <Socials />
        </div>
      </div>
    </div>
  )
}

/** Sítě ze Studia (`global.socialni-site`), jinak řádek z prototypu. */
function Socials() {
  const { data } = useChrome()
  const block = data.blocks.socials
  const rows = (block?.items ?? []).filter((row) => row.label?.trim() && row.value?.trim())
  if (!rows.length) return <span>{SOCIALS_FALLBACK}</span>
  return (
    <span>
      {rows.map((row, index) => (
        <span key={`${row.label}-${index}`}>
          {index > 0 && " · "}
          <a
            href={row.value.trim()}
            target="_blank"
            rel="noreferrer"
            {...editable(block, `items.${block?.items.indexOf(row)}.value`)}
          >
            {row.label.trim()}
          </a>
        </span>
      ))}
    </span>
  )
}
