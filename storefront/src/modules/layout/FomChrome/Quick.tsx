"use client"

import { editable } from "@c3studium/valecms/edit"
import Image from "next/image"
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { galleryUrl, itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"

import type { ActivityKey } from "./activities"
import ActivityDialog from "./ActivityDialog"
import { useChrome } from "./context"
import { QUICK } from "./copy"
import { useFocusTrap, usePresence } from "./hooks"

import q from "./quick.module.scss"

/**
 * Rychlý vstup „Aktivity" — kroužky, tábory a workshopy. Řádek otevře okno aktivity
 * (ActivityDialog: fotka, popis, přihláška, rozvrh); lístek se mezitím schová
 * a vrátí se po „← Aktivity" nebo Escape.
 *
 * Počítač (≥1200 px): lístek pod odkazem „Aktivity" uprostřed hlavičky.
 * Tablet na šířku (900–1199 px): pod pravou částí lišty, otvírá ho žluté
 * tlačítko „Aktivity" vedle hledání. Telefon: spodní list,
 * otvírá ho „Vstup" uprostřed lišty pod palcem.
 */
export default function Quick() {
  useEditRerender()
  const { data, open, hide, showActivity } = useChrome()
  const block = data.blocks.quick
  const title = block?.title?.trim() || QUICK.title
  const note = block?.accent?.[0]?.trim() || QUICK.note
  const isOpen = open === "quick"
  const { mounted, on } = usePresence(isOpen, 700)
  const ref = useRef<HTMLDivElement>(null)
  const [detail, setDetail] = useState<ActivityKey | null>(null)
  useFocusTrap(ref, isOpen && !detail)

  /* Zavřený rychlý vstup = zavřené i okno aktivity. */
  useEffect(() => {
    if (!isOpen) setDetail(null)
  }, [isOpen])

  /* Kotva lístku: levý okraj odkazu „Aktivity" v hlavičce, je-li vidět. */
  const [anchor, setAnchor] = useState<number | null>(null)
  /* Horní hrana lístku: skutečný spodek hlavičky (při posunu je nižší než `--fom-nav`). */
  const [top, setTop] = useState<number | null>(null)
  useLayoutEffect(() => {
    if (!isOpen) return
    const link = document.querySelector<HTMLElement>("[data-quick-anchor]")
    setAnchor(link?.offsetParent ? Math.round(link.getBoundingClientRect().left) : null)
    const bar = link?.closest("header") ?? document.querySelector<HTMLElement>("header")
    const bottom = bar?.getBoundingClientRect().bottom
    setTop(bottom && bottom > 0 ? Math.round(bottom) : null)
  }, [isOpen])

  const back = () => {
    const key = detail
    setDetail(null)
    window.setTimeout(() => ref.current?.querySelector<HTMLElement>(`[data-key="${key}"]`)?.focus(), 60)
  }

  return (
    <div
      id="fom-quick"
      className={q.layer}
      hidden={!mounted}
      data-on={on || undefined}
      data-detail={(isOpen && detail) || undefined}
      data-anchor={anchor !== null || undefined}
      style={{ ...(anchor !== null ? { "--qx": `${anchor - 18}px` } : {}), ...(top !== null ? { "--qy": `${top}px` } : {}) } as CSSProperties}
    >
      <div className={q.scrim} onClick={() => (detail ? back() : hide({ focus: false }))} aria-hidden="true" />
      <div
        ref={ref}
        className={q.panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-hidden={detail ? true : undefined}
        inert={detail ? true : undefined}
        data-lenis-prevent
      >
        <span className={q.grab} aria-hidden="true" />
        <div className={q.head}>
          <div>
            <span className={q.title} {...editable(block, "title")}>
              {title}
            </span>
            <span className={q.note} {...editable(block, "accent.0")}>
              {note}
            </span>
          </div>
          <button type="button" className={q.x} aria-label="Zavřít" onClick={() => hide()}>
            ✕
          </button>
        </div>

        <ul className={q.list}>
          {QUICK.tiles.map((tile, index) => (
            <li key={tile.key}>
              <button
                type="button"
                className={q.row}
                data-key={tile.key}
                aria-haspopup="dialog"
                onClick={(e) => {
                  // Kroužky a Tábory mají velké okno s průvodcem; ostatní okno aktivity tady.
                  const key: ActivityKey = tile.key
                  if (key === "krouzky" || key === "tabory" || key === "akce") showActivity(key, e.currentTarget)
                  else setDetail(key)
                }}
              >
                <span className={q.thumb}>
                  <Image src={galleryUrl(block, index, tile.img)} alt="" fill sizes="96px" />
                </span>
                <span className={q.text}>
                  <b className={q.name} {...editableItem(block, tile.key)}>
                    <i aria-hidden="true">{String(index + 1).padStart(2, "0")}</i>
                    {itemText(block, tile.key, tile.name)}
                  </b>
                  <small {...editableItem(block, tile.key, "note")}>
                    {itemText(block, tile.key, tile.sub, "note")}
                  </small>
                </span>
                <span className={q.arrow} aria-hidden="true">
                  →
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <ActivityDialog which={isOpen ? detail : null} onBack={back} onClose={() => hide()} />
    </div>
  )
}
