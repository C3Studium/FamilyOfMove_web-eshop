"use client"

import { EditableText, useText } from "@c3studium/valecms/texts"
import { clearanceInfo, discountFromReference, getProductPrice } from "@lib/util/get-product-price"
import { packagingPriceCzkOf } from "@lib/util/packaging"
import { isPriceOnRequest } from "@lib/util/price-on-request"
import { voucherConfig, voucherFromLabel } from "@lib/util/voucher-amount"
import type { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { usePriceReference } from "@modules/products/ProductPage/product/details/Cta/Price/use-price-reference"

import { money } from "./shared"

/**
 * Cena výrobku — stejná pravidla jako dosavadní `ProductPrice`
 * (ProductPage/…/Cta/Price), jen v podobě FoM cenovky.
 *
 * - Sleva: procento i přeškrtnutá cena z NEJNIŽŠÍ CENY ZA 30 DNÍ PŘED SLEVOU
 *   (§ 12a ZOS, `usePriceReference`). Bez reference se sleva neukazuje vůbec.
 * - Kus s vadou: žádné přeškrtnutí, jen „Cena kusu s vadou" a poučení.
 * - Cena po domluvě: místo částky „Cena po domluvě".
 * - Balné u ceny (§ 1811 odst. 2 OZ) — ne až v košíku.
 */
export function usePriceInfo(
  product: HttpTypes.StoreProduct,
  variant: HttpTypes.StoreProductVariant | undefined
) {
  const { cheapestPrice, variantPrice } = getProductPrice({ product, variantId: variant?.id })
  const selected = variant ? variantPrice : cheapestPrice
  const onRequest = isPriceOnRequest(product.metadata as Record<string, unknown> | null)
  const amount = selected?.calculated_price_number as number | undefined
  const hasPrice = !onRequest && amount != null
  const isSale = selected?.price_type === "sale"
  const currency = String(selected?.currency_code ?? "czk")
  const reference = usePriceReference(isSale ? selected?.variant_id : undefined, currency)
  const lowest = reference.status === "ready" ? reference.reference.lowest_30d : null
  const percent = isSale ? discountFromReference(amount, lowest) : null
  const showReference = isSale && percent != null && lowest != null
  /* Bez zvolené varianty a s různými cenami variant: „od". */
  const amounts = new Set(
    (product.variants ?? [])
      .map((v) => v.calculated_price?.calculated_amount)
      .filter((v): v is number => typeof v === "number")
  )
  const from = !variant && amounts.size > 1

  return {
    hasPrice,
    onRequest,
    amount: amount ?? null,
    currency,
    label: hasPrice ? `${from ? "od " : ""}${money(amount!, currency)}` : onRequest ? "Cena po domluvě" : "Cena na dotaz",
    showReference,
    lowest,
    percent,
    complete: reference.status === "ready" && Boolean(reference.reference.complete),
    saleName: reference.status === "ready" ? reference.reference.sale_name?.trim() || null : null,
    clearance: clearanceInfo(product),
    packaging: packagingPriceCzkOf(product as { metadata?: Record<string, unknown> | null }),
  }
}

export type PriceInfo = ReturnType<typeof usePriceInfo>

/** Žlutá cenovka (prototyp `.note.price`). */
export function PriceTag({
  info,
  label,
  voucher,
  product,
  className,
  wasClassName,
  saleClassName,
}: {
  info: PriceInfo
  label: string
  /** Poukaz s vlastní částkou — místo ceny dolní mez. */
  voucher: boolean
  product: HttpTypes.StoreProduct
  className: string
  wasClassName: string
  saleClassName: string
}) {
  const voucherLabel = voucher
    ? voucherFromLabel(voucherConfig(product.metadata as Record<string, unknown> | null))
    : null
  return (
    <div className={className} data-testid="product-price-tag">
      <small>
        {info.showReference ? (
          <span className={saleClassName} data-testid="sale-name">
            {info.saleName ?? "Sleva"} −{info.percent} %
          </span>
        ) : (
          label
        )}
      </small>
      {info.showReference && info.lowest != null && (
        <s
          className={wasClassName}
          data-testid="price-reference"
          data-value={info.lowest}
          aria-label={`Předchozí cena ${money(info.lowest, info.currency)}`}
        >
          {money(info.lowest, info.currency)}
        </s>
      )}
      <b data-testid={voucher ? "voucher-price-from" : "product-price"} data-value={info.amount ?? undefined}>
        {voucherLabel ?? info.label}
      </b>
    </div>
  )
}

/** Povinné věty pod cenou (reference § 12a, kus s vadou, cena po domluvě, balné). */
export function PriceNotes({ info, className }: { info: PriceInfo; className: string }) {
  const texty = {
    "produkt.cena_po_domluve": useText("produkt.cena_po_domluve"),
  }
  const lines = [
    info.onRequest && texty["produkt.cena_po_domluve"] ? (
      <p key="por" data-testid="price-on-request-note">
        <EditableText id="produkt.cena_po_domluve" />
      </p>
    ) : null,
    info.showReference && info.complete ? (
      <p key="ref" data-testid="price-reference-note">
        Přeškrtnutá cena je nejnižší cena za 30 dní před slevou.
      </p>
    ) : null,
    info.clearance && info.hasPrice ? (
      <p key="clear" data-testid="clearance-price-note">
        {info.clearance.damage ? "Cena kusu s uvedenou vadou. " : "Cena kusu s vadou. "}I kus s vadou můžete do 14 dnů od
        převzetí <LocalizedClientLink href="/odstoupeni-od-smlouvy">vrátit</LocalizedClientLink>; vadu, kvůli které je
        levnější, ale reklamovat nelze.
      </p>
    ) : null,
    info.hasPrice ? (
      <p key="pack" data-testid="product-packaging-price">
        {info.packaging > 0
          ? `+ balné ${info.currency.toLowerCase() === "czk" ? money(info.packaging, "czk") : `${info.packaging.toLocaleString("cs-CZ")} Kč`} za kus`
          : <EditableText id="products.price_5" />}
      </p>
    ) : null,
  ].filter(Boolean)

  return lines.length ? <div className={className}>{lines}</div> : null
}
