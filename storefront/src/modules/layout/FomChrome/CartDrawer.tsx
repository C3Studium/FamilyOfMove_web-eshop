"use client"

import { surfaceRoot, useStudioSurface } from "@c3studium/valecms/edit"
import Image from "next/image"
import { useEffect, useRef, useState, type CSSProperties } from "react"

import { deleteLineItem, removeBundleFromCart, updateLineItem } from "@lib/data/cart"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { PLATCE_DPH } from "@lib/util/dph"
import { convertToLocale } from "@lib/util/money"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { tornNote, tornRect } from "@modules/products/FomProduct/torn"

import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { CART } from "./copy"
import { useFocusTrap, usePresence } from "./hooks"
import type { ChromeCartLine } from "./types"

import s from "./style.module.scss"
import c from "./cart.module.scss"

type Label = keyof typeof CART

/* Natržená levá hrana listu a lístek prázdného košíku (prototyp shop-cart/CartDrawer). */
const EDGE = tornRect(21, 7, "l")
const EMPTY = tornNote(77)

/** Jedna velikost („M", „XL", „128") → „Velikost M"; jinak provedení, jak je. */
const SIZE = /^(XXS|XS|S|M|L|XL|XXL|XXXL|\d{2,3})$/i

/**
 * Šuplík košíku (prototyp `shop-cart/CartDrawer` — fom-product-page,
 * fom-checkout i fom-eshop-page mají tentýž) nad skutečným košíkem z Medusy:
 * natržený list zprava, hlavička „Košík · 1 ks · Zavřít", řádky s náhledem na
 * žlutém lístku, počtem ± a odebráním (server akce `@lib/data/cart` — po nich
 * se layout překreslí s novým košíkem), doprava zdarma, mezisoučet, doprava,
 * celkem, černé „K pokladně →" a dvě jistoty. Na telefonu přes celou šířku.
 *
 * Částky jsou z Medusy (součty řádků a `cart.total`); řádek „Doprava" je text
 * ze Studia — cena dopravy se počítá až v pokladně.
 */
export default function CartDrawer() {
  useEditRerender()
  const { data, open, hide } = useChrome()
  const block = data.blocks.cart
  const t = (label: Label) => itemText(block, label, CART[label])
  /* Povrch „Košík v menu" ve Studiu — šuplík se v rámu otevře sám. */
  const studio = useStudioSurface("kosik-panel")
  const isOpen = open === "cart" || studio
  const { mounted, on } = usePresence(isOpen, 600)
  const ref = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  useFocusTrap(ref, open === "cart")

  /* Po otevření fokus na „Zavřít" (prototyp), Esc zavírá. */
  useEffect(() => {
    if (open !== "cart") return
    const timer = window.setTimeout(() => closeRef.current?.focus({ preventScroll: true }), 300)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide()
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener("keydown", onKey)
    }
  }, [open, hide])

  const cart = data.cart
  const lines = cart?.lines ?? []
  const products = lines.filter((line) => line.kind === "product")
  const currency = cart?.currencyCode ?? "czk"
  const money = (amount: number) => convertToLocale({ amount, currency_code: currency })
  const free = cart?.freeShipping
  const subtotal = products.reduce((sum, line) => sum + line.total, 0)
  const count = cart?.count ?? 0
  const checkoutLabel = t("panel.pokladna").replace(/\s*→\s*$/, "")

  return (
    <aside
      id="fom-cart"
      className={s.layer}
      role="dialog"
      aria-modal="true"
      aria-label={t("panel.nadpis")}
      hidden={!mounted}
      data-on={on || undefined}
    >
      <div className={s.scrim} onClick={() => hide()} aria-hidden="true" />
      <div
        ref={ref}
        className={c.drawer}
        style={{ "--edge": EDGE } as CSSProperties}
        data-testid="nav-cart-dropdown"
        data-lenis-prevent
        {...surfaceRoot("kosik-panel")}
      >
        <div className={c.dh}>
          <h3>
            <span {...editableItem(block, "panel.nadpis")}>{t("panel.nadpis")}</span>
            {count > 0 && (
              <small>
                {count} <span {...editableItem(block, "panel.ks")}>{t("panel.ks")}</span>
              </small>
            )}
          </h3>
          <button
            ref={closeRef}
            type="button"
            className={c.x}
            aria-label="Zavřít"
            onClick={() => hide()}
          >
            {/* Čtverec s ✕ jako ostatní okna; text ze Studia zůstává (skrytý, editovatelný). */}
            <span className={c.sr} {...editableItem(block, "panel.zavrit")}>
              {t("panel.zavrit")}
            </span>
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        <div className={c.body}>
          {free && products.length > 0 && (
            <div className={c.free} aria-live="polite">
              {free.reached ? (
                <span {...editableItem(block, "doprava.radek-splneno")}>{t("doprava.radek-splneno")}</span>
              ) : (
                <span>
                  <span {...editableItem(block, "doprava.radek")}>{t("doprava.radek")}</span>{" "}
                  <b>{money(free.remaining)}</b>
                </span>
              )}
              <i aria-hidden="true">
                <u style={{ "--p": free.reached ? 1 : free.percentage / 100 } as CSSProperties} />
              </i>
            </div>
          )}

          {products.length ? (
            <ul className={c.lines}>
              {lines.map((line, index) =>
                line.kind === "product" ? (
                  <Line
                    key={line.id}
                    line={line}
                    index={index}
                    money={money}
                    sizeLabel={t("panel.velikost")}
                    removeLabel={t("panel.odebrat")}
                    removeEdit={editableItem(block, "panel.odebrat")}
                  />
                ) : (
                  <li key={line.id} className={c.fee}>
                    <span>{line.title}</span>
                    <em>{money(line.total)}</em>
                  </li>
                )
              )}
            </ul>
          ) : (
            <div className={c.empty}>
              <div className={c.note} style={{ "--nc": EMPTY } as CSSProperties}>
                <span {...editableItem(block, "panel.prazdny")}>{t("panel.prazdny")}</span>
              </div>
              <ChromeLink to="/store" className={c.more} {...editableItem(block, "panel.pokracovat")}>
                {t("panel.pokracovat")}
              </ChromeLink>
            </div>
          )}
        </div>

        {products.length > 0 && (
          <div className={c.df}>
            <div className={c.row}>
              <span {...editableItem(block, "panel.mezisoucet")}>{t("panel.mezisoucet")}</span>
              <span>{money(subtotal)}</span>
            </div>
            <div className={c.row}>
              <span {...editableItem(block, "panel.doprava")}>{t("panel.doprava")}</span>
              <span {...editableItem(block, "panel.doprava.text")}>{t("panel.doprava.text")}</span>
            </div>
            <div className={`${c.row} ${c.total}`}>
              <span>
                <span {...editableItem(block, "panel.celkem")}>{t("panel.celkem")}</span>
                {PLATCE_DPH && <small> vč. DPH</small>}
              </span>
              <b data-testid="cart-subtotal" data-value={cart?.total ?? 0}>
                {money(cart?.total ?? 0)}
              </b>
            </div>
            <ChromeLink to="/checkout" className={c.cta} data-testid="go-to-cart-button">
              <span {...editableItem(block, "panel.pokladna")}>{checkoutLabel}</span>
              <svg viewBox="0 0 22 12" aria-hidden="true">
                <path d="M0 6h20M15 1l5 5-5 5" />
              </svg>
            </ChromeLink>
            <div className={c.meta}>
              <span {...editableItem(block, "panel.jistota.1")}>{t("panel.jistota.1")}</span>
              <span {...editableItem(block, "panel.jistota.2")}>{t("panel.jistota.2")}</span>
            </div>
            <ChromeLink to="/store" className={c.more} {...editableItem(block, "panel.pokracovat")}>
              {t("panel.pokracovat")}
            </ChromeLink>
          </div>
        )}
      </div>
    </aside>
  )
}

/**
 * Řádek výrobku (prototyp `shop-cart/CartLine`). Mínus u posledního kusu ho
 * odebere; sada odchází celá. Strop = co je skladem, nejvýš deset.
 */
function Line({
  line,
  index,
  money,
  sizeLabel,
  removeLabel,
  removeEdit,
}: {
  line: ChromeCartLine
  index: number
  money: (amount: number) => string
  sizeLabel: string
  removeLabel: string
  removeEdit: Record<string, string | undefined>
}) {
  const [pending, setPending] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const quantity = pending ?? line.quantity
  const busy = pending !== null

  const change = async (next: number) => {
    setError(null)
    setPending(Math.max(0, next))
    try {
      if (next > 0) await updateLineItem({ lineId: line.id, quantity: next })
      else if (line.bundleId) await removeBundleFromCart(line.bundleId)
      else await deleteLineItem(line.id)
    } catch (caught) {
      setError((caught as Error)?.message || "Množství se nepovedlo změnit.")
    } finally {
      setPending(null)
    }
  }

  const product = line.handle ? `/products/${line.handle}` : "/store"
  const variant = SIZE.test(line.variant.trim()) ? `${sizeLabel} ${line.variant.trim()}` : line.variant

  return (
    <li className={c.line} data-testid="cart-item" aria-busy={busy || undefined}>
      <ChromeLink
        to={product}
        className={c.th}
        style={{ "--nc": tornNote(index + 31) } as CSSProperties}
        tabIndex={-1}
        aria-hidden="true"
      >
        {line.thumbnail ? <Image src={line.thumbnail} alt="" fill sizes="64px" /> : null}
      </ChromeLink>
      <div className={c.info}>
        <b>
          <ChromeLink to={product} data-testid="product-link">
            {line.title}
          </ChromeLink>
        </b>
        {variant && <small data-testid="cart-item-variant">{variant}</small>}
        <span className={c.q} data-testid="cart-item-quantity" data-value={quantity}>
          <button
            type="button"
            aria-label={quantity <= 1 ? "Odebrat z košíku" : "Méně"}
            disabled={busy}
            onClick={() => change(quantity - 1)}
          >
            −
          </button>
          <output aria-live="polite">{quantity}</output>
          <button
            type="button"
            aria-label="Více"
            disabled={busy || quantity >= line.max}
            onClick={() => change(quantity + 1)}
          >
            +
          </button>
        </span>
        {error && (
          <span className={c.error} role="alert">
            {error}
          </span>
        )}
      </div>
      <div className={c.rt}>
        <b>{money(line.total)}</b>
        <button
          type="button"
          className={c.rm}
          disabled={busy}
          data-testid="cart-item-remove-button"
          onClick={() => change(0)}
        >
          <span {...removeEdit}>{removeLabel}</span>
        </button>
      </div>
    </li>
  )
}
