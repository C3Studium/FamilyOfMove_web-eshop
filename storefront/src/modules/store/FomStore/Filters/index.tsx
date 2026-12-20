"use client"

/*
 * Filtry e-shopu — port `.filters` (akordeon) z prototypu 04-eshop.
 * Na počítači a tabletu na šířku lepivý sloupec vlevo, na telefonu a tabletu
 * na výšku spodní list (otvírá ho tlačítko „Filtry" v liště výpisu).
 *
 * Skupiny: Kategorie (s počty), Cena (dva jezdce), Barva, Velikost, Dostupnost.
 * Skupina bez hodnot (žádná barva / velikost v katalogu) se nevykreslí.
 */
import { editable } from "@c3studium/valecms/edit"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { useScrollLock } from "@lib/hooks/use-scroll-lock"
import { convertToLocale } from "@lib/util/money"
import { itemFieldPath, itemText, type CopyBlock } from "@lib/util/site-copy"
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { productsWord, type FomColor, type FomFilters } from "../catalogue"
import { tornNote } from "../torn"
import s from "./style.module.scss"

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ")

export type CategoryFacet = { handle: string; name: string; count: number }

type Props = {
  filters: FomFilters
  categories: CategoryFacet[]
  colors: FomColor[]
  sizes: string[]
  price: { max: number; step: number; currency: string }
  resultCount: number
  activeCount: number
  open: boolean
  onClose: () => void
  /** Tlačítko „Zobrazit N produktů" ve spodním listu (zavře a dojede na mřížku). */
  onDone?: () => void
  onChange: (patch: Partial<FomFilters>) => void
  onClear: () => void
  block?: CopyBlock
}

type GroupId = "k" | "p" | "c" | "s" | "a"

export default function Filters({
  filters,
  categories,
  colors,
  sizes,
  price,
  resultCount,
  activeCount,
  open,
  onClose,
  onDone,
  onChange,
  onClear,
  block,
}: Props) {
  useEditRerender()
  useScrollLock(open)
  const uid = useId()
  const rootRef = useRef<HTMLElement>(null)
  const [openGroups, setOpenGroups] = useState<Record<GroupId, boolean>>({ k: true, p: true, c: false, s: false, a: false })

  const t = (label: string, fallback: string, field: "value" | "note" = "value") => itemText(block, label, fallback, field)
  const ed = (label: string, field: "value" | "note" = "value") => {
    const path = itemFieldPath(block, label, field)
    return path ? editable(block, path) : {}
  }

  /* Spodní list: Escape zavře, fokus do listu. */
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    const id = window.setTimeout(() => rootRef.current?.focus({ preventScroll: true }), 60)
    return () => {
      window.removeEventListener("keydown", onKey)
      window.clearTimeout(id)
    }
  }, [open, onClose])

  const fmt = (n: number) => convertToLocale({ amount: n, currency_code: price.currency })
  const lo = filters.pmin ?? 0
  const hi = filters.pmax ?? price.max
  const setRange = (which: "lo" | "hi", raw: number) => {
    let a = which === "lo" ? raw : lo
    let b = which === "hi" ? raw : hi
    if (a > b - price.step) {
      if (which === "lo") a = Math.max(0, b - price.step)
      else b = Math.min(price.max, a + price.step)
    }
    onChange({ pmin: a <= 0 ? null : a, pmax: b >= price.max ? null : b })
  }

  const toggleIn = (key: "k" | "c" | "s", value: string) => {
    const list = filters[key]
    onChange({ [key]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value] } as Partial<FomFilters>)
  }

  const badge = (g: GroupId) => {
    if (g === "k") return filters.k.length || ""
    if (g === "c") return filters.c.length || ""
    if (g === "s") return filters.s.length || ""
    if (g === "a") return filters.a ? 1 : ""
    return filters.pmin != null || filters.pmax != null ? 1 : ""
  }

  const group = (g: GroupId, label: string, fallback: string, body: ReactNode) => {
    const isOpen = openGroups[g]
    const bodyId = `${uid}-${g}`
    return (
      <div className={cx(s.accI, isOpen && s.open)} key={g}>
        <button
          type="button"
          aria-expanded={isOpen}
          aria-controls={bodyId}
          onClick={() => setOpenGroups((o) => ({ ...o, [g]: !o[g] }))}
        >
          <span>
            <span {...ed(label)}>{t(label, fallback)}</span>
            {badge(g) !== "" && <em>{badge(g)}</em>}
          </span>
          <i className={s.pl} aria-hidden="true" />
        </button>
        <div className={s.accB} id={bodyId} role="region" aria-label={t(label, fallback)}>
          <div>
            <div className={s.inner} inert={!isOpen || undefined}>
              {body}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const shown = resultCount
  const doneLabel = `${t("zobrazit", "Zobrazit")} ${shown} ${productsWord(shown)}`

  return (
    <aside
      ref={rootRef}
      className={cx(s.filters, open && s.on)}
      aria-label={t("nadpis", "Filtry")}
      tabIndex={-1}
      data-bg-keep=""
      style={{ "--nc": tornNote(203) } as CSSProperties}
    >
      <div className={s.fhd}>
        <h3 {...ed("nadpis")}>{t("nadpis", "Filtry")}</h3>
        {activeCount > 0 && (
          <button type="button" className={s.clear} onClick={onClear}>
            <span {...ed("zrusit")}>{t("zrusit", "Zrušit vše")}</span>
          </button>
        )}
      </div>

      {categories.length > 0 &&
        group(
          "k",
          "kategorie",
          "Kategorie",
          categories.map((c) => (
            <label key={c.handle} className={cx(s.opt, !c.count && !filters.k.includes(c.handle) && s.dis)}>
              <input type="checkbox" checked={filters.k.includes(c.handle)} onChange={() => toggleIn("k", c.handle)} />
              <span className={s.bx} aria-hidden="true" />
              {c.name}
              <span className={s.n}>{c.count}</span>
            </label>
          ))
        )}

      {price.max > 0 &&
        group(
          "p",
          "cena",
          "Cena",
          <div className={s.price}>
            <div className={s.vals} aria-hidden="true">
              <span>{fmt(lo)}</span>
              <span>{fmt(hi)}</span>
            </div>
            <div className={s.rng}>
              <i className={s.tr} />
              <i className={s.fl} style={{ left: `${(lo / price.max) * 100}%`, right: `${100 - (hi / price.max) * 100}%` }} />
              <input
                type="range"
                min={0}
                max={price.max}
                step={price.step}
                value={lo}
                aria-label={t("cena.od", "Cena od")}
                aria-valuetext={fmt(lo)}
                onChange={(e) => setRange("lo", Number(e.target.value))}
              />
              <input
                type="range"
                min={0}
                max={price.max}
                step={price.step}
                value={hi}
                aria-label={t("cena.do", "Cena do")}
                aria-valuetext={fmt(hi)}
                onChange={(e) => setRange("hi", Number(e.target.value))}
              />
            </div>
          </div>
        )}

      {colors.length > 0 &&
        group(
          "c",
          "barva",
          "Barva",
          <div className={s.sw}>
            {colors.map((c) => (
              <label key={c.key} title={c.label}>
                <input type="checkbox" checked={filters.c.includes(c.key)} onChange={() => toggleIn("c", c.key)} aria-label={c.label} />
                <i style={{ "--c": c.hex ?? undefined } as CSSProperties} />
              </label>
            ))}
          </div>
        )}

      {sizes.length > 0 &&
        group(
          "s",
          "velikost",
          "Velikost",
          <div className={s.sz}>
            {sizes.map((z) => (
              <label key={z}>
                <input type="checkbox" checked={filters.s.includes(z)} onChange={() => toggleIn("s", z)} />
                <span>{z}</span>
              </label>
            ))}
          </div>
        )}

      {group(
        "a",
        "dostupnost",
        "Dostupnost",
        <>
          <label className={s.switch}>
            <input type="checkbox" checked={filters.a} onChange={(e) => onChange({ a: e.target.checked })} />
            <i aria-hidden="true" />
            <span {...ed("skladem")}>{t("skladem", "Jen skladem")}</span>
          </label>
          <p className={s.hint} {...ed("skladem.pozn")}>
            {t("skladem.pozn", "Skladem posíláme do 2 pracovních dnů.")}
          </p>
        </>
      )}

      <div className={s.fnote} style={{ "--nc": tornNote(204) } as CSSProperties}>
        <small {...ed("tip", "note")}>{t("tip", "Nevíš velikost?", "note")}</small>
        <span {...ed("tip")}>{t("tip", "Mikiny jsou volné, ber svoji obvyklou.")}</span>
      </div>

      <button type="button" className={s.done} onClick={onDone ?? onClose}>
        {doneLabel}
      </button>
    </aside>
  )
}

/** Počet aktivních filtrů (štítky v liště, číslo na tlačítku Filtry). */
export const activeFilterCount = (f: FomFilters) =>
  f.k.length + f.c.length + f.s.length + (f.a ? 1 : 0) + (f.pmin != null || f.pmax != null ? 1 : 0) + (f.q ? 1 : 0)
