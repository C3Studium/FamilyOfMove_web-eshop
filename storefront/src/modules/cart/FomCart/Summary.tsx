"use client"

import type { HttpTypes } from "@medusajs/types"

import { editable } from "@c3studium/valecms/edit"
import { EditableText, TextSlot, useText } from "@c3studium/valecms/texts"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { PLATCE_DPH } from "@lib/util/dph"
import { discountRowLabel } from "@lib/util/gift-voucher-code"
import { cartNeedsVoucherSetup, GIFT_VOUCHER_SETUP_ID } from "@lib/util/gift-voucher-setup"
import { convertToLocale } from "@lib/util/money"
import { cartNeedsShipping } from "@lib/util/needs-shipping"
import { dobirkaFeeSubtotal, packagingSubtotal, productLines } from "@lib/util/packaging"
import { hasPriceOnRequestLine } from "@lib/util/price-on-request"
import { itemText, type CopyBlock } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import type { ShippingFrom } from "@modules/cart/shipping-from"

import { kus, SUMMARY } from "./copy"
import type { FreeShipping } from "./types"
import s from "./style.module.scss"

type Cart = HttpTypes.StoreCart

/** Kam pokladna otevře — stejné pravidlo jako dosavadní `getCheckoutStep` košíku. */
const checkoutStep = (cart: Cart) =>
  !cart?.shipping_address?.address_1 || !cart.email
    ? "address"
    : cart.shipping_methods?.length === 0
      ? "delivery"
      : "payment"

export const Arrow = () => (
  <svg viewBox="0 0 22 12" aria-hidden="true" className={s.arrow}>
    <path d="M0 6h20M15 1l5 5-5 5" />
  </svg>
)

/**
 * Shrnutí (prototyp `.sumbox`). Součty počítá stejně jako `CartTotals`:
 * mezisoučet PŘED slevou (`item_subtotal`), sleva jen na zboží, doprava
 * po slevě, balné a doběrečné zvlášť, DPH jen u plátce. Dokud doprava není
 * zvolená, ukáže „od …" (§ 1820 OZ), nikdy „0 Kč".
 */
export default function Summary({
  cart,
  block,
  shippingFrom,
  freeShipping,
  seller,
}: {
  cart: Cart
  block?: CopyBlock
  shippingFrom: ShippingFrom | null
  freeShipping: FreeShipping | null
  seller: string
}) {
  const texty = {
    "kosik.cena_po_domluve": useText("kosik.cena_po_domluve"),
  }
  const t = (label: keyof typeof SUMMARY) => itemText(block, label, SUMMARY[label])
  const ed = (label: keyof typeof SUMMARY) => editableItem(block, label)
  const currency = cart.currency_code
  const money = (amount: number) => convertToLocale({ amount, currency_code: currency })

  const count = productLines(cart.items).reduce((sum, item) => sum + item.quantity, 0)
  const packaging = packagingSubtotal(cart.items as any)
  const dobirkaFee = dobirkaFeeSubtotal(cart.items as any)
  const subtotal = Number(cart.item_subtotal ?? cart.item_total ?? 0) - (dobirkaFee ?? 0)
  const discount = Number((cart as any).item_discount_total ?? cart.discount_total ?? 0)
  const noShipping = (cart.items?.length ?? 0) > 0 && !cartNeedsShipping(cart as any)
  const shippingChosen = noShipping || (cart.shipping_methods?.length ?? 0) > 0
  const shippingAmount = Number(cart.shipping_total ?? cart.shipping_subtotal ?? 0)
  const voucherPending = cartNeedsVoucherSetup(cart as never)

  const discountLabel =
    discountRowLabel(cart.promotions as any) ??
    (() => {
      const codes = (cart.promotions ?? [])
        .filter((p) => p && !p.is_automatic && p.code)
        .map((p) => String(p.code))
      return codes.length ? `Sleva ${codes.join(", ")}` : "Sleva"
    })()

  const shippingValue = shippingChosen ? (
    money(shippingAmount)
  ) : freeShipping?.reached ? (
    <span className={s.ok}>zdarma ✓</span>
  ) : shippingFrom?.amount != null && !(shippingFrom.pickupFree && shippingFrom.amount > 0) ? (
    <>
      {shippingFrom.amount === 0 ? "zdarma" : `od ${money(shippingFrom.amount)}`} ·{" "}
      <span {...ed("doprava.vyber")}>{t("doprava.vyber")}</span>
    </>
  ) : shippingFrom?.pickupFree && (shippingFrom.amount ?? 0) > 0 ? (
    <span {...ed("doprava.vyber")}>{t("doprava.vyber")}</span>
  ) : (
    <>
      podle zvolené dopravy —{" "}
      <LocalizedClientLink href="/doprava-a-platba" target="_blank" rel="noopener">
        ceník
      </LocalizedClientLink>
    </>
  )

  return (
    <div className={s.sum}>
      <h2 className={s.sumTitle} {...editable(block, "title")}>
        {block?.title?.trim() || "Shrnutí"}
      </h2>

      <div className={s.rows}>
        <div>
          <span>
            <span {...ed("mezisoucet")}>{t("mezisoucet")}</span> · {count} {kus(count)}
          </span>
          <b data-testid="cart-subtotal" data-value={subtotal}>
            {money(subtotal)}
          </b>
        </div>
        {packaging !== null && (
          <>
            <div className={s.sub}>
              <span>Výrobky</span>
              <b data-testid="cart-products-subtotal">{money(subtotal - packaging)}</b>
            </div>
            <div className={s.sub}>
              <span>Balné</span>
              <b data-testid="cart-packaging">{money(packaging)}</b>
            </div>
          </>
        )}
        {discount > 0 && (
          <div className={s.dc}>
            <span>{discountLabel}</span>
            <b data-testid="cart-discount" data-value={discount}>
              − {money(discount)}
            </b>
          </div>
        )}
        {!noShipping && (
          <div className={shippingChosen ? undefined : s.mt}>
            <span {...ed("doprava")}>{t("doprava")}</span>
            <b data-testid="cart-shipping">{shippingValue}</b>
          </div>
        )}
        {!shippingChosen && shippingFrom?.pickupFree && (shippingFrom.amount ?? 0) > 0 && (
          <>
            <div className={s.sub}>
              <span>Osobní odběr</span>
              <b>zdarma</b>
            </div>
            <div className={s.sub}>
              <span>Poštou</span>
              <b>od {money(shippingFrom.amount ?? 0)}</b>
            </div>
          </>
        )}
        {dobirkaFee !== null && (
          <div>
            <span>Platba na dobírku</span>
            <b data-testid="cart-dobirka-fee">{money(dobirkaFee)}</b>
          </div>
        )}
        {PLATCE_DPH && (
          <div>
            <span>Daně</span>
            <b data-testid="cart-taxes">{money(Number(cart.tax_total ?? 0))}</b>
          </div>
        )}
        {Number(cart.gift_card_total ?? 0) > 0 && (
          <div className={s.dc}>
            <span>Dárkové karty</span>
            <b data-testid="cart-gift-card-amount">− {money(Number(cart.gift_card_total))}</b>
          </div>
        )}
      </div>

      <div className={s.total}>
        <span>
          <span {...ed("celkem")}>{t("celkem")}</span>
          {PLATCE_DPH && (
            <small {...ed("dph")}>{t("dph")}</small>
          )}
          {!shippingChosen && <small>doprava se přičte podle výběru</small>}
        </span>
        <b data-testid="cart-total" data-value={cart.total ?? 0}>
          {money(Number(cart.total ?? 0))}
        </b>
      </div>

      {hasPriceOnRequestLine(cart.items as any) && texty["kosik.cena_po_domluve"] && (
        <p className={s.small} data-testid="cart-price-on-request-note">
          <EditableText id="kosik.cena_po_domluve" />
        </p>
      )}

      {/* Nenastavený dárkový poukaz zamyká cestu k pokladně — backend by
          takový košík stejně nedokončil. Odkaz vede k jeho nastavení. */}
      {voucherPending ? (
        <div className={s.blocked} data-testid="checkout-blocked">
          <a
            className={`${s.cta} ${s.go}`}
            href={`#${GIFT_VOUCHER_SETUP_ID}`}
            onClick={(event) => {
              const panel = document.getElementById(GIFT_VOUCHER_SETUP_ID)
              if (!panel) return
              event.preventDefault()
              scrollWithLenis(panel)
            }}
          >
            <span>Nastavit dárkový poukaz</span>
            <Arrow />
          </a>
          <EditableText id="kosik.poukaz_nastavit" as="p" className={s.small} />
        </div>
      ) : (
        <LocalizedClientLink
          href={`/checkout?step=${checkoutStep(cart)}`}
          className={`${s.cta} ${s.go}`}
          data-testid="checkout-button"
        >
          <span {...ed("pokladna")}>{t("pokladna")}</span>
          <Arrow />
        </LocalizedClientLink>
      )}
      <TextSlot ids={["kosik.poukaz_nastavit", "kosik.dobirka_poplatek"]} className={s.small} />

      <div className={s.meta}>
        {shippingFrom?.pickupFree && <span {...ed("vyhoda.odber")}>{t("vyhoda.odber")}</span>}
        <span {...ed("vyhoda.vraceni")}>{t("vyhoda.vraceni")}</span>
        <span {...ed("vyhoda.podpora")}>{t("vyhoda.podpora")}</span>
      </div>

      <div className={s.pays} aria-label="Platební metody">
        {(currency?.toLowerCase() === "eur"
          ? ["VISA", "MASTERCARD", "APPLE PAY", "G PAY", "PŘEVOD"]
          : ["VISA", "MASTERCARD", "APPLE PAY", "G PAY", "PŘEVOD", "DOBÍRKA"]
        ).map((chip) => (
          <span key={chip}>{chip}</span>
        ))}
      </div>

      <p className={s.legal}>
        <span>
          <span {...ed("prodava")}>{t("prodava")}</span> {seller}
        </span>
        <LocalizedClientLink href="/smluvni-podminky">Obchodní podmínky</LocalizedClientLink>
        <LocalizedClientLink href="/ochrana-osobnich-udaju">Ochrana údajů</LocalizedClientLink>
        <LocalizedClientLink href="/doprava-a-platba">Doprava a platba</LocalizedClientLink>
      </p>
    </div>
  )
}
