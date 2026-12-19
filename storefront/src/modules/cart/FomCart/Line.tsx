"use client"

import Image from "next/image"
import { useEffect, useRef, useState } from "react"
import type { HttpTypes } from "@medusajs/types"

import { deleteLineItem, removeBundleFromCart, updateLineItem } from "@lib/data/cart"
import { EditableText, TextSlot, useText } from "@c3studium/valecms/texts"
import { maxPurchasableQuantity, availabilityLabel, type Availability } from "@lib/util/availability"
import { isMadeToOrderLine, type ProductionLeadTime } from "@lib/util/commission"
import { isDobirkaFeeLine } from "@lib/util/dobirka"
import { voucherLineSummary } from "@lib/util/gift-voucher-code"
import { isGiftVoucherProductLine } from "@lib/util/gift-voucher-setup"
import { stitekZakazky } from "@lib/util/made-to-order"
import { convertToLocale } from "@lib/util/money"
import { PACKAGING_TITLE } from "@lib/util/packaging"
import { isPriceOnRequestLine, PRICE_ON_REQUEST_LINE_LABEL } from "@lib/util/price-on-request"
import { LEGAL_LINKS } from "@modules/checkout/components/legal-consent/labels"
import { GiftVoucherLineSetup } from "@modules/cart/components/gift-voucher-setup"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import s from "./line.module.scss"

type Line = HttpTypes.StoreCartLineItem

const money = (amount: number, currency: string) =>
  convertToLocale({ amount, currency_code: currency })

const lineTotal = (item: Line) =>
  typeof item.total === "number"
    ? item.total
    : Number(item.unit_price ?? 0) * Number(item.quantity ?? 0)

/** „Velikost M · Černá" z voleb varianty; jedna velikost UNI → „Univerzální velikost". */
function variantText(item: Line): { size: string | null; rest: string[] } {
  const options = (item.variant?.options ?? []) as Array<{
    value?: string | null
    option?: { title?: string | null } | null
  }>
  if (options.length) {
    const sizeOption = options.find((o) => /velikost|size/i.test(o.option?.title ?? ""))
    const rest = options
      .filter((o) => o !== sizeOption)
      .map((o) => o.value ?? "")
      .filter(Boolean)
    return { size: sizeOption?.value ?? null, rest }
  }
  const title = item.variant_title || item.variant?.title || ""
  if (!title || /^default/i.test(title)) return { size: null, rest: [] }
  return { size: null, rest: [title.replace(/\s*\/\s*/g, " · ")] }
}

export default function FomLine({
  item,
  index,
  currencyCode,
  packaging,
  madeToOrderTerms,
  voucherAnchor,
  canSave,
  availability,
  labels,
}: {
  item: Line
  index: number
  currencyCode: string
  /** Balné tohoto výrobku — ukáže se pod cenou. */
  packaging: Line | null
  madeToOrderTerms: ProductionLeadTime | null
  /** Nese nastavení poukazu kotvu `#nastaveni-poukazu`? (jen první nenastavený) */
  voucherAnchor: boolean
  /** Přihlášený zákazník — „Uložit na později" jde do jeho oblíbených (účet › Oblíbené). */
  canSave: boolean
  /** Dostupnost varianty; `undefined` = nevíme, štítek se nekreslí. */
  availability?: Availability
  labels: {
    remove: string
    removeBundle: string
    save: string
    perPiece: string
    removeEdit: Record<string, string | undefined>
    removeBundleEdit: Record<string, string | undefined>
    saveEdit: Record<string, string | undefined>
    perPieceEdit: Record<string, string | undefined>
  }
}) {
  const texty = {

    "zakazka.stitek": useText("zakazka.stitek"),
    "zakazka.stitek_zaloha": useText("zakazka.stitek_zaloha"),
    "zakazka.stitek_zaloha_po_domluve": useText("zakazka.stitek_zaloha_po_domluve"),
    "zakazka.stitek_vyroba": useText("zakazka.stitek_vyroba"),
  }
  const [pending, setPending] = useState<number | null>(null)
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [bump, setBump] = useState(0)
  const firstRender = useRef(true)

  const quantity = pending ?? item.quantity
  const busy = pending !== null || leaving
  const bundleId = item.metadata?.bundle_id as string | undefined

  /* Číslo „poskočí", když se z Medusy vrátí nové množství (prototyp .bump). */
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    setBump((n) => n + 1)
  }, [item.quantity])

  /* Zakázka je vždy jeden kus na řádek (každý kus má vlastní zadání a cenu). */
  const madeToOrder = isMadeToOrderLine(item as any)
  const limit = madeToOrder ? 1 : Math.min(maxPurchasableQuantity(item.variant, 10), 10)

  const remove = async () => {
    setError(null)
    setLeaving(true)
    try {
      if (bundleId) await removeBundleFromCart(bundleId)
      else await deleteLineItem(item.id)
    } catch (caught) {
      setLeaving(false)
      setError((caught as Error)?.message || "Položku se nepovedlo odebrat.")
    }
  }

  /* „Uložit na později" (prototyp data-later): do oblíbených přihlášeného
     zákazníka přes /api/wishlist/items, pak z košíku pryč. */
  const saveForLater = async () => {
    if (!item.variant_id) return
    setError(null)
    setLeaving(true)
    const saved = await fetch("/api/wishlist/items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ variant_id: item.variant_id }),
    })
      .then((response) => response.ok)
      .catch(() => false)
    if (!saved) {
      setLeaving(false)
      setError("Uložit se to nepovedlo. Zkus to prosím znovu.")
      return
    }
    await remove()
  }

  const change = async (next: number) => {
    if (next < 1) return remove()
    setError(null)
    setPending(next)
    try {
      await updateLineItem({ lineId: item.id, quantity: next })
    } catch (caught) {
      setError((caught as Error)?.message || "Množství se nepovedlo změnit.")
    } finally {
      setPending(null)
    }
  }

  /* Doběrečné — poplatek za způsob platby, ne zboží: bez fotky, počtu
     i odebrání (zmizí, když se zvolí jiná platba). */
  if (isDobirkaFeeLine(item)) {
    return (
      <li className={`${s.ln} ${s.fee}`} data-testid="dobirka-fee-row">
        <div className={s.body}>
          <h3 className={s.name}>{item.title}</h3>
          <p className={s.meta}><EditableText id="kosik.dobirka_poplatek" /></p>
        </div>
        <div className={s.tot}>
          <b>{money(lineTotal(item), currencyCode)}</b>
        </div>
      </li>
    )
  }

  const href = item.product_handle ? `/products/${item.product_handle}` : "/store"
  const title = item.product_title || item.title || ""
  const { size, rest } = variantText(item)
  const priceOnRequest = lineTotal(item) <= 0 && isPriceOnRequestLine(item as any)
  const total = lineTotal(item)
  const original = Number(item.original_total ?? total)
  const reduced = !priceOnRequest && total < original - 0.005
  const unit = item.quantity > 0 ? total / item.quantity : Number(item.unit_price ?? 0)
  const thumb = item.thumbnail || item.variant?.product?.images?.[0]?.url || null

  const voucherSummary = voucherLineSummary(item.metadata as Record<string, unknown> | null)
  const isVoucher = isGiftVoucherProductLine(item as never)
  const voucherTodo = !voucherSummary && isVoucher
  const madeToOrderLabel = madeToOrder
    ? stitekZakazky(texty, {
        depositPercentage: madeToOrderTerms?.deposit_percentage,
        maxDays: madeToOrderTerms?.production_time_max_days,
        priceOnRequest: isPriceOnRequestLine(item as never),
      }) || null
    : null

  const packagingAmount = packaging ? lineTotal(packaging) : 0

  return (
    <li
      className={s.ln}
      data-leaving={leaving || undefined}
      aria-busy={busy || undefined}
      data-testid="product-row"
      style={{ "--i": index } as React.CSSProperties}
    >
      <LocalizedClientLink
        href={href}
        className={s.th}
        tabIndex={-1}
        aria-hidden="true"
        data-variant={index % 4}
      >
        {thumb ? (
          <Image src={thumb} alt="" fill sizes="(orientation: portrait) 90px, 116px" className={s.img} />
        ) : null}
      </LocalizedClientLink>

      <div className={s.body}>
        <h3 className={s.name}>
          <LocalizedClientLink href={href} data-testid="product-title">
            {title}
          </LocalizedClientLink>
        </h3>
        <p className={s.meta} data-testid="product-variant">
          {size === "UNI" ? (
            "Univerzální velikost"
          ) : size ? (
            <>
              Velikost <em>{size}</em>
            </>
          ) : null}
          {rest.length ? `${size ? " · " : ""}${rest.join(" · ")}` : null}
          {!priceOnRequest && (
            <>
              {size || rest.length ? " · " : ""}
              {money(unit, currencyCode)} <span {...labels.perPieceEdit}>{labels.perPiece}</span>
            </>
          )}
        </p>

        {voucherSummary && (
          <p className={s.meta} data-testid="cart-gift-voucher-summary">
            {voucherSummary}
          </p>
        )}
        <TextSlot id="cart.item_1" className={s.todo} />
        {voucherTodo && (
          <p className={s.todo} data-testid="cart-gift-voucher-todo">
            <EditableText id="cart.item_1" />
          </p>
        )}

        {madeToOrderLabel ? (
          <LocalizedClientLink
            href={LEGAL_LINKS.termsMadeToOrder}
            className={s.mto}
            target="_blank"
            rel="noopener"
            data-testid="cart-made-to-order-badge"
          >
            {madeToOrderLabel}
          </LocalizedClientLink>
        ) : !isVoucher && availability ? (
          <p className={s.stk} data-kind={availability}>
            {availabilityLabel[availability]}
          </p>
        ) : null}

        <div className={s.acts}>
          {canSave && !bundleId && !isVoucher && !madeToOrder && item.variant_id && (
            <button
              type="button"
              onClick={saveForLater}
              disabled={busy}
              data-testid="product-save-later-button"
              {...labels.saveEdit}
            >
              {labels.save}
            </button>
          )}
          <button
            type="button"
            onClick={remove}
            disabled={busy}
            data-testid="product-delete-button"
            {...(bundleId ? labels.removeBundleEdit : labels.removeEdit)}
          >
            {leaving ? "Odebírám…" : bundleId ? labels.removeBundle : labels.remove}
          </button>
        </div>
        {error && (
          <p className={s.error} role="alert" data-testid="product-error-message">
            {error}
          </p>
        )}
      </div>

      <div className={s.qbox} role="group" aria-label="Množství" data-testid="product-select-button">
        <button
          type="button"
          onClick={() => change(quantity - 1)}
          disabled={busy}
          aria-label={quantity <= 1 ? "Odebrat z košíku" : "Méně"}
        >
          −
        </button>
        <output aria-live="polite">{quantity}</output>
        <button
          type="button"
          onClick={() => change(quantity + 1)}
          disabled={busy || quantity >= limit}
          aria-label="Více"
          title={quantity >= limit && !busy ? "Víc kusů tohohle výrobku objednat nejde" : undefined}
        >
          +
        </button>
      </div>

      <div className={s.tot}>
        {reduced && (
          <del className={s.was} data-testid="product-original-price">
            {money(original, currencyCode)}
          </del>
        )}
        <b key={bump} data-bump={bump > 0 || undefined} data-testid="product-price">
          {priceOnRequest ? PRICE_ON_REQUEST_LINE_LABEL : money(total, currencyCode)}
        </b>
        {!priceOnRequest && item.quantity > 1 && (
          <small>
            {item.quantity} × {money(unit, currencyCode)}
          </small>
        )}
        {packaging && (
          <small data-testid="packaging-note">
            {PACKAGING_TITLE}
            {Number(packaging.quantity ?? 0) > 1 ? ` ${Number(packaging.quantity)}×` : ""}{" "}
            {money(packagingAmount, currencyCode)}
          </small>
        )}
      </div>

      {/* Nastavení dárkového poukazu přes celou šířku řádku (hodnota, podoba,
          obdarovaný) — bez něj košík k pokladně nepustí. */}
      {isVoucher && (
        <div className={s.voucher}>
          <GiftVoucherLineSetup line={item} currencyCode={currencyCode} anchor={voucherAnchor} />
        </div>
      )}
    </li>
  )
}
