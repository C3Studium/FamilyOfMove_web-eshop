"use client"

import Image from "next/image"
import { useSearchParams } from "next/navigation"
import type { CSSProperties } from "react"

import { EditableText, useText } from "@c3studium/valecms/texts"
import { useLegalFacts } from "@lib/legal/facts-context"
import type { ComgatePaymentMethod } from "@lib/util/comgate"
import { isMadeToOrderLine } from "@lib/util/commission"
import { isDobirkaFeeLine } from "@lib/util/dobirka"
import { PLATCE_DPH } from "@lib/util/dph"
import { discountRowLabel } from "@lib/util/gift-voucher-code"
import { parcelNote, type ProductionPaymentMode } from "@lib/util/made-to-order"
import { convertToLocale } from "@lib/util/money"
import { cartNeedsShipping } from "@lib/util/needs-shipping"
import { dobirkaFeeSubtotal, isPackagingLine, packagingSubtotal } from "@lib/util/packaging"
import {
  hasPriceOnRequestLine,
  isPriceOnRequestLine,
  isZeroChargeCart,
  PRICE_ON_REQUEST_LINE_LABEL,
  zeroChargeCopy,
} from "@lib/util/price-on-request"
import type { CopyBlock } from "@lib/util/site-copy"
import type { ShippingFrom } from "@modules/cart/shipping-from"
import DiscountCode from "@modules/checkout/components/discount-code"
import { LEGAL_LINKS } from "@modules/checkout/components/legal-consent/labels"
import { chargeSplit, describePayment } from "@modules/checkout/components/pre-contract-info"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import type { UrlStep } from "./types"
import { ActionButton, copyText } from "./ui"
import s from "./style.module.scss"

/* Natržené okraje náhledů (prototyp: --nc z tornNote) — pár tvarů dokola. */
const TORN = [
  "polygon(2% 4%, 97% 0, 100% 95%, 4% 100%)",
  "polygon(0 2%, 100% 5%, 97% 100%, 3% 96%)",
  "polygon(4% 0, 100% 3%, 98% 97%, 0 100%)",
  "polygon(1% 5%, 98% 1%, 100% 100%, 2% 95%)",
]

/**
 * Souhrn objednávky vpravo (`.sumbox` prototypu): položky, součty, celkem,
 * hlavní tlačítko kroku a drobné ujištění dole.
 *
 * Součty počítá stejně jako `CartTotals` a rekapitulace staré pokladny —
 * mezisoučet PŘED slevou (`item_subtotal`), doběrečné zvlášť, sleva jen na
 * zboží, doprava „od …", dokud není zvolená (§ 1820 OZ), daně jen pro
 * plátce DPH, záloha zakázky pod celkem. Slevový kód je sdílená komponenta.
 */
export default function Summary({
  cart,
  step,
  productionMode,
  shippingFrom,
  comgateMethods,
  copy,
}: {
  cart: any
  step: UrlStep
  productionMode: ProductionPaymentMode | null
  shippingFrom: ShippingFrom | null
  comgateMethods: ComgatePaymentMethod[]
  copy?: CopyBlock
}) {
  const texty = {
    "kosik.cena_po_domluve": useText("kosik.cena_po_domluve"),
  }
  const facts = useLegalFacts()
  const searchParams = useSearchParams()
  const currency_code = cart.currency_code
  const money = (amount?: number | null) => convertToLocale({ amount: amount ?? 0, currency_code })

  const items = ((cart.items ?? []) as any[]).filter((item) => !isDobirkaFeeLine(item) && !isPackagingLine(item))
  const packaging = packagingSubtotal(cart.items)
  const dobirkaFee = dobirkaFeeSubtotal(cart.items)
  const subtotal = (cart.item_subtotal ?? cart.item_total ?? 0) - (dobirkaFee ?? 0)
  const discount = cart.item_discount_total ?? cart.discount_total ?? 0
  const manualCodes = ((cart.promotions ?? []) as any[])
    .filter((promotion) => promotion && !promotion.is_automatic && promotion.code)
    .map((promotion) => String(promotion.code))
  const discountLabel =
    discountRowLabel(cart.promotions) ?? (manualCodes.length ? `Sleva (${manualCodes.join(", ")})` : "Sleva")

  const noShipping = items.length > 0 && !cartNeedsShipping(cart)
  const shippingMethod = cart.shipping_methods?.at(-1)
  const shippingChosen = noShipping || Boolean(shippingMethod)
  const shippingTotal = cart.shipping_total ?? cart.shipping_subtotal ?? 0

  /* Platba: volba ComGate z adresy, jinak relace na košíku. */
  const { now: chargeNow, later } = chargeSplit(productionMode, cart.total ?? 0)
  const zeroCharge = isZeroChargeCart(cart, chargeNow)
  const payment = zeroCharge
    ? { label: zeroChargeCopy(cart).reviewLabel }
    : describePayment({
        comgateOptionId: step === "review" || step === "payment" ? searchParams.get("method") : null,
        comgateMethods,
        providerId: cart.payment_collection?.payment_sessions?.[0]?.provider_id,
        paidByGiftcard: cart.gift_cards?.length > 0 && cart.total === 0,
      })
  const viaGateway = Boolean(searchParams.get("method")) || String(cart.payment_collection?.payment_sessions?.[0]?.provider_id ?? "").startsWith("pp_comgate")
  const last = step === "review"
  const hasMadeToOrder = ((cart.items ?? []) as any[]).some(isMadeToOrderLine)

  const nadpis = copyText(copy, "nadpis")
  const upravit = copyText(copy, "upravit")
  const vraceni = copyText(copy, "vraceni")
  const doprava = copyText(copy, "doprava")
  const sellerName = String(facts["seller.name"] ?? "").trim()

  return (
    <div className={s.sumbox} data-lenis-prevent>
      <h2>
        <span {...nadpis.attrs}>{nadpis.text}</span>
        <LocalizedClientLink href="/cart" {...upravit.attrs}>
          {upravit.text}
        </LocalizedClientLink>
      </h2>

      <ul className={s.mini}>
        {items.map((item, index) => {
          const agreedLater = isPriceOnRequestLine(item)
          const thumb = item.thumbnail || item.variant?.product?.images?.[0]?.url
          return (
            <li key={item.id}>
              <span className={s.th} style={{ "--nc": TORN[index % TORN.length] } as CSSProperties}>
                {thumb ? <Image src={thumb} alt="" fill sizes="44px" /> : null}
                {item.quantity > 1 ? <i>{item.quantity}</i> : null}
              </span>
              <div>
                <b>{item.product_title ?? item.title}</b>
                <small>{item.variant_title || (item.quantity > 1 ? `${item.quantity} ks` : "")}</small>
              </div>
              <span>{agreedLater ? PRICE_ON_REQUEST_LINE_LABEL : money(item.total)}</span>
            </li>
          )
        })}
      </ul>

      <div className={s.rows}>
        <div>
          <span>Mezisoučet</span>
          <b data-testid="cart-subtotal">{money(subtotal)}</b>
        </div>
        {packaging !== null ? (
          <>
            <div className={s.sub}>
              <span>Výrobky</span>
              <b>{money(subtotal - packaging)}</b>
            </div>
            <div className={s.sub}>
              <span>Balné</span>
              <b>{money(packaging)}</b>
            </div>
          </>
        ) : null}
        {discount ? (
          <div className={s.dc}>
            <span>{discountLabel}</span>
            <b data-testid="cart-discount">− {money(discount)}</b>
          </div>
        ) : null}
        {!noShipping ? (
          <div className={shippingChosen ? "" : s.mt}>
            <span>Doprava{shippingMethod ? ` · ${shippingMethod.name}` : ""}</span>
            <b data-testid="cart-shipping">
              {shippingChosen ? (
                shippingTotal === 0 ? (
                  "zdarma"
                ) : (
                  money(shippingTotal)
                )
              ) : shippingFrom?.amount != null ? (
                shippingFrom.amount === 0 ? (
                  "zdarma"
                ) : (
                  `od ${money(shippingFrom.amount)}`
                )
              ) : (
                <LocalizedClientLink href={LEGAL_LINKS.shipping} target="_blank" rel="noopener">
                  podle ceníku
                </LocalizedClientLink>
              )}
            </b>
          </div>
        ) : null}
        {dobirkaFee !== null ? (
          <div>
            <span>Platba na dobírku</span>
            <b data-testid="cart-dobirka-fee">{money(dobirkaFee)}</b>
          </div>
        ) : null}
        <div className={payment ? "" : s.mt}>
          <span>Platba</span>
          <b>{payment?.label ?? "vybereš v kroku 04"}</b>
        </div>
        {PLATCE_DPH ? (
          <div>
            <span>Daně</span>
            <b data-testid="cart-taxes">{money(cart.tax_total)}</b>
          </div>
        ) : null}
        {cart.gift_card_total ? (
          <div className={s.dc}>
            <span>Dárkové karty</span>
            <b>− {money(cart.gift_card_total)}</b>
          </div>
        ) : null}
      </div>

      <div className={s.total}>
        <span>
          Celkem
          {PLATCE_DPH ? <small>vč. DPH</small> : null}
          {!shippingChosen ? <small>doprava se přičte podle výběru</small> : null}
        </span>
        <b data-testid="cart-total">{money(cart.total)}</b>
      </div>

      {productionMode?.has_made_to_order ? (
        <div className={s.deposit} data-testid="production-payment-recap">
          <div>
            <span>Zaplatíte teď</span>
            <b>{money(chargeNow)}</b>
          </div>
          {later > 0 ? (
            <div>
              <span>Zbývá doplatit</span>
              <b>{money(later)}</b>
            </div>
          ) : null}
          <p>{later > 0 ? <EditableText id="zakazka.doplatek_recap" /> : "Platíte celou částku — pak už nic neřešíte."}</p>
          {later > 0 && parcelNote(productionMode) ? <p>{parcelNote(productionMode)}</p> : null}
        </div>
      ) : null}

      {hasPriceOnRequestLine(cart.items) && texty["kosik.cena_po_domluve"] ? (
        <p className={s.small}><EditableText id="kosik.cena_po_domluve" /></p>
      ) : null}

      <ActionButton className={last ? s.goLast : undefined} />

      {last && viaGateway ? (
        <p className={s.secure}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="5" y="10" width="14" height="10" rx="1.5" />
            <path d="M8 10V7a4 4 0 0 1 8 0v3" />
          </svg>
          Platba proběhne u zabezpečené platební brány ComGate.
        </p>
      ) : null}

      <div className={s.discount}>
        <DiscountCode cart={cart} />
      </div>

      <div className={s.meta}>
        {!hasMadeToOrder ? <span {...vraceni.attrs}>{vraceni.text}</span> : null}
        <LocalizedClientLink href={LEGAL_LINKS.shipping} {...doprava.attrs}>
          {doprava.text}
        </LocalizedClientLink>
      </div>

      <p className={s.legal}>
        {sellerName && !sellerName.includes("DOPLNIT") ? <span>Prodává {sellerName}</span> : null}
        <LocalizedClientLink href={LEGAL_LINKS.terms}>Obchodní podmínky</LocalizedClientLink>
        <LocalizedClientLink href={LEGAL_LINKS.privacy}>Ochrana údajů</LocalizedClientLink>
      </p>
    </div>
  )
}
