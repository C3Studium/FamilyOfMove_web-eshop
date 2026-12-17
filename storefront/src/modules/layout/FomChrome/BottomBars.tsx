"use client"

import { editable } from "@c3studium/valecms/edit"
import { usePathname } from "next/navigation"
import { useEffect, useRef } from "react"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"

import { useChrome } from "./context"
import { FAQ_COPY, NAV, QUICK } from "./copy"
import ChromeLink from "./ChromeLink"
import { BoltIcon, CartIcon, NewsIcon, SearchIcon, UserIcon } from "./icons"

import b from "./bars.module.scss"

const CLEARANCE = "--nav-bottom-clearance"

/**
 * Spodek chromu: lišta „Máš otázku?" s tlačítky „Rychlý vstup" a „FAQ"
 * (tablet a počítač pevně dole, na telefonu na konci stránky) a spodní lišta
 * pod palcem (telefon — tam je „Vstup" uprostřed).
 *
 * „Rychlý vstup" dřív plaval nad obsahem uprostřed obrazovky; klient
 * (3. 12. 2026): nedává tam smysl. Na šířku je v hlavičce vedle „Účet"
 * (lístek pod lištou), tady zůstává jen pro tablet na výšku.
 *
 * Výšku toho, co je dole pevně (lišta telefonu, nebo lišta FAQ), zveřejňuje
 * na `<html>` jako `--nav-bottom-clearance` — podle ní se nad ni zvedá pruh
 * „K pokladně" v košíku, lišta cookies, oznámení i dorovnání konce stránky.
 */
export default function BottomBars() {
  useEditRerender()
  const { data, open, show, toggle } = useChrome()
  const nav = data.blocks.nav
  const faq = data.blocks.faq
  const quick = data.blocks.quick
  const n = (label: keyof typeof NAV) => itemText(nav, label, NAV[label] as string)
  const count = data.cart?.count ?? 0
  const onNews = /\/aktuality(\/|$)/.test(usePathname() ?? "")
  const locked = open !== null && open !== "acc"
  // Lišta FAQ zůstává vidět s otevřeným FAQ (panel z ní vyjíždí) i s lístkem Rychlého vstupu.
  const barLocked = locked && open !== "faq" && open !== "quick"

  /* Zveřejnění výšky spodní lišty (`--nav-bottom-clearance`). */
  const dockRef = useRef<HTMLElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = document.documentElement
    let last: string | null = null
    const publish = () => {
      const dock = dockRef.current
      const bar = barRef.current
      let height = 0
      if (dock && getComputedStyle(dock).display !== "none") {
        const bottom = Number.parseFloat(getComputedStyle(dock).bottom)
        height = dock.getBoundingClientRect().height + (Number.isFinite(bottom) ? bottom : 0)
      } else if (bar && getComputedStyle(bar).position === "fixed") {
        height = bar.getBoundingClientRect().height
      }
      const next = height ? `${Math.round(height)}px` : null
      if (next === last) return
      last = next
      if (next) root.style.setProperty(CLEARANCE, next)
      else root.style.removeProperty(CLEARANCE)
    }
    publish()
    let later = 0
    const publishLater = () => {
      publish()
      window.clearTimeout(later)
      later = window.setTimeout(publish, 320)
    }
    window.addEventListener("resize", publish)
    window.addEventListener("shop:viewport", publishLater)
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(publish)
    if (dockRef.current) observer?.observe(dockRef.current)
    if (barRef.current) observer?.observe(barRef.current)
    return () => {
      observer?.disconnect()
      window.clearTimeout(later)
      window.removeEventListener("resize", publish)
      window.removeEventListener("shop:viewport", publishLater)
      root.style.removeProperty(CLEARANCE)
    }
  }, [])

  return (
    <>
      <div ref={barRef} className={b.faqbar} data-lock={barLocked || undefined} data-shop-nad-klavesnici="skryt">
        <button
          type="button"
          className={b.faqText}
          aria-controls="fom-faq"
          aria-expanded={open === "faq"}
          onClick={(event) => toggle("faq", event.currentTarget)}
        >
          <b {...editableItem(faq, "lista")}>{itemText(faq, "lista", FAQ_COPY.lista)}</b>
          <span {...editableItem(faq, "lista.text")}>
            {itemText(faq, "lista.text", FAQ_COPY["lista.text"])}
          </span>
        </button>
        <div className={b.faqActions}>
          <button
            type="button"
            className={b.quick}
            aria-controls="fom-quick"
            aria-haspopup="dialog"
            onClick={(event) => show("quick", event.currentTarget)}
          >
            <i aria-hidden="true">
              <BoltIcon />
            </i>
            <span {...editable(quick, "title")}>{quick?.title?.trim() || QUICK.title}</span>
          </button>
          <button
            type="button"
            className={b.faqBtn}
            aria-controls="fom-faq"
            aria-expanded={open === "faq"}
            onClick={(event) => toggle("faq", event.currentTarget)}
          >
            <span {...editableItem(faq, "lista.tlacitko")}>
              {itemText(faq, "lista.tlacitko", FAQ_COPY["lista.tlacitko"]).replace(/\s*[↑↓]\s*$/, "")}
            </span>
            <em aria-hidden="true">↑</em>
          </button>
        </div>
      </div>

      {/* Dorovnání konce stránky o výšku pevné lišty dole. */}
      <div className={b.spacer} aria-hidden="true" />

      <nav
        ref={dockRef}
        className={b.dock}
        aria-label="Rychlá navigace"
        data-lock={locked || undefined}
        data-shop-nad-klavesnici="skryt"
      >
        {/* Menu je v hlavičce vpravo nahoře (klient 17. 12. 2026); tady Aktuality = blog. */}
        <ChromeLink to="/aktuality" data-current={onNews || undefined}>
          <NewsIcon />
          <span {...editableItem(nav, "dok.aktuality")}>{n("dok.aktuality")}</span>
        </ChromeLink>
        <button
          type="button"
          aria-controls="fom-search"
          aria-expanded={open === "search"}
          onClick={(event) => show("search", event.currentTarget)}
        >
          <SearchIcon />
          <span {...editableItem(nav, "dok.hledat")}>{n("dok.hledat")}</span>
        </button>
        <button
          type="button"
          className={b.mid}
          aria-controls="fom-quick"
          aria-expanded={open === "quick"}
          onClick={(event) => show("quick", event.currentTarget)}
        >
          <i>
            <BoltIcon />
          </i>
          <span {...editableItem(nav, "dok.vstup")}>{n("dok.vstup")}</span>
        </button>
        <button
          type="button"
          aria-controls="fom-cart"
          aria-expanded={open === "cart"}
          aria-label={`${n("dok.kosik")}, ${count}`}
          onClick={(event) => show("cart", event.currentTarget)}
        >
          <CartIcon />
          {count > 0 && <b aria-hidden="true">{count}</b>}
          <span aria-hidden="true" {...editableItem(nav, "dok.kosik")}>
            {n("dok.kosik")}
          </span>
        </button>
        <button
          type="button"
          data-acc
          aria-controls="fom-acc"
          aria-pressed={open === "acc"}
          onClick={(event) => toggle("acc", event.currentTarget)}
        >
          <UserIcon />
          <span {...editableItem(nav, "dok.ucet")}>{n("dok.ucet")}</span>
        </button>
      </nav>
    </>
  )
}
