"use client"

import { editableDoc } from "@c3studium/valecms/edit"
import { useCallback, useEffect, useRef, useState } from "react"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { useLegalFacts } from "@lib/legal/facts-context"
import { renderInline } from "@lib/legal/inline"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { useContactDialog } from "@modules/layout/ContactDialog"

import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { FAQ_COPY } from "./copy"
import { useFocusTrap } from "./hooks"

import q from "./faq.module.scss"

/**
 * Panel FAQ (prototyp fom-aktuality `FaqDrawer`): vyjede nahoru z lišty
 * „Máš otázku?". Vlevo otázky, vpravo odpověď na vybranou a pod ní výzva
 * „Napiš nám" (otevře kontaktní okno). Na počítači vede od vybrané otázky
 * k odpovědi čárkovaná žlutá linka; výběr jde i najetím myší.
 *
 * Patička tu není — je na konci každé stránky (`Footer`).
 */
export default function FaqDrawer() {
  useEditRerender()
  const { data, open, hide } = useChrome()
  const contact = useContactDialog()
  const block = data.blocks.faq
  const t = (label: keyof typeof FAQ_COPY) => itemText(block, label, FAQ_COPY[label])
  const isOpen = open === "faq"
  const facts = useLegalFacts()
  const items = data.faq

  const [cur, setCur] = useState(0)
  const [swap, setSwap] = useState(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const ansRef = useRef<HTMLDivElement>(null)
  const pathRef = useRef<SVGPathElement>(null)
  const dotRef = useRef<SVGCircleElement>(null)
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([])
  useFocusTrap(panelRef, isOpen)

  const pick = (index: number) => {
    if (index === cur) return
    setCur(index)
    setSwap((value) => value + 1)
    // Jeden sloupec (telefon): odpověď je pod otázkami — dojet k ní.
    const svg = pathRef.current?.ownerSVGElement
    if (svg && getComputedStyle(svg).display === "none") {
      requestAnimationFrame(() => ansRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }))
    }
  }

  // Linka od vybrané otázky k odpovědi; při změně se „dokreslí".
  const link = useCallback(
    (animate: boolean) => {
      const inner = innerRef.current
      const answer = ansRef.current
      const row = rowRefs.current[cur]
      const path = pathRef.current
      const dot = dotRef.current
      const svg = path?.ownerSVGElement
      if (!inner || !answer || !row || !path || !dot || !svg) return
      if (getComputedStyle(svg).display === "none") return
      const box = inner.getBoundingClientRect()
      const arrow = (row.querySelector("[data-arrow]") as HTMLElement | null)?.getBoundingClientRect()
      if (!arrow) return
      const target = answer.getBoundingClientRect()
      const x0 = arrow.right - box.left + 10
      const y0 = arrow.top + arrow.height / 2 - box.top
      const x1 = target.left - box.left - 2
      const y1 = Math.min(Math.max(y0, target.top - box.top + 36), target.bottom - box.top - 36)
      const xm = x0 + (x1 - x0) * 0.5
      path.setAttribute("d", `M${x0} ${y0}H${xm}V${y1}H${x1}`)
      dot.setAttribute("cx", String(x1))
      dot.setAttribute("cy", String(y1))
      const length = path.getTotalLength()
      path.style.transition = "none"
      if (!animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        path.style.strokeDasharray = "5 6"
        path.style.strokeDashoffset = "0"
        return
      }
      path.style.strokeDasharray = `${length} ${length}`
      path.style.strokeDashoffset = String(length)
      requestAnimationFrame(() => {
        path.style.transition = "stroke-dashoffset .55s cubic-bezier(.76,0,.24,1)"
        path.style.strokeDashoffset = "0"
        window.setTimeout(() => {
          path.style.transition = "none"
          path.style.strokeDasharray = "5 6"
        }, 600)
      })
    },
    [cur]
  )

  useEffect(() => {
    if (isOpen) link(true)
  }, [cur, isOpen, link])

  useEffect(() => {
    if (!isOpen) return
    // Panel vyjíždí 0,8 s — linku dokreslit, až stojí.
    const timer = window.setTimeout(() => link(true), 450)
    const redraw = () => link(false)
    const panel = panelRef.current
    window.addEventListener("resize", redraw)
    panel?.addEventListener("scroll", redraw, { passive: true })
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener("resize", redraw)
      panel?.removeEventListener("scroll", redraw)
    }
  }, [isOpen, link])

  const answer = (text: string) =>
    text
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean)
      .map((paragraph, index) => (
        <p key={index}>{renderInline(paragraph, { hrefFor: (path) => path, facts })}</p>
      ))

  const item = items[cur] ?? items[0]
  const tab = isOpen ? 0 : -1
  const number = (index: number) => String(index + 1).padStart(2, "0")

  return (
    <>
      <div className={q.scrim} data-on={isOpen || undefined} onClick={() => hide()} aria-hidden="true" />
      <div
        ref={panelRef}
        id="fom-faq"
        className={q.panel}
        data-on={isOpen || undefined}
        role="dialog"
        aria-modal="true"
        aria-label={t("nadpis")}
        aria-hidden={!isOpen}
        inert={!isOpen || undefined}
        data-lenis-prevent
      >
        <div ref={innerRef} className={q.inner}>
          {/* Naležato na telefonu jen čtverec s ✕ jako ostatní okna (faq.module.scss). */}
          <button type="button" className={q.close} aria-label="Zavřít" onClick={() => hide()} tabIndex={tab}>
            <span className={q.closeText} aria-hidden="true">
              Zavřít
            </span>{" "}
            <span aria-hidden="true">✕</span>
          </button>
          <svg className={q.link} aria-hidden="true" focusable="false">
            <path ref={pathRef} />
            <circle ref={dotRef} r="4" />
          </svg>

          <div className={q.left}>
            <h2 {...editableItem(block, "nadpis")}>{t("nadpis")}</h2>
            <p className={q.hint}>
              <span className={q.hintWide} {...editableItem(block, "napoveda")}>
                {t("napoveda")}
              </span>
              <span className={q.hintNarrow} {...editableItem(block, "napoveda.telefon")}>
                {t("napoveda.telefon")}
              </span>{" "}
              <em aria-hidden="true">→</em>
            </p>
            <ul className={q.list}>
              {items.map((row, index) => (
                <li
                  key={`${row.q}-${index}`}
                  {...(row.docId && row.docType ? editableDoc({ id: row.docId }, row.docType) : {})}
                >
                  <button
                    ref={(el) => {
                      rowRefs.current[index] = el
                    }}
                    type="button"
                    className={q.row}
                    data-on={index === cur || undefined}
                    aria-pressed={index === cur}
                    tabIndex={tab}
                    onMouseEnter={() => {
                      if (window.matchMedia("(hover: hover) and (pointer: fine)").matches) pick(index)
                    }}
                    onClick={() => pick(index)}
                  >
                    <span className={q.n}>{number(index)}</span>
                    <span className={q.qq}>{row.q}</span>
                    <span className={q.tag}>{row.tag}</span>
                    <span className={q.arrow} data-arrow aria-hidden="true">
                      →
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <ChromeLink to="/dotazy" className={q.all} tabIndex={tab} {...editableItem(block, "vse")}>
              {t("vse")}
            </ChromeLink>
          </div>

          <aside className={q.right}>
            {item && (
              <div ref={ansRef} className={q.answer} key={swap} aria-live="polite">
                <small>
                  <span {...editableItem(block, "odpoved")}>{t("odpoved")}</span> <b>{number(cur)}</b>
                </small>
                <h3>{item.q}</h3>
                <div className={q.text}>{answer(item.a)}</div>
              </div>
            )}
            <button
              type="button"
              className={q.cta}
              tabIndex={tab}
              onClick={() => {
                hide()
                contact.open()
              }}
            >
              <span {...editableItem(block, "kontakt")}>{t("kontakt")}</span>
              <em aria-hidden="true">→</em>
            </button>
            <span className={q.sub} {...editableItem(block, "kontakt.pozn")}>
              {t("kontakt.pozn")}
            </span>
          </aside>
        </div>
      </div>
    </>
  )
}
