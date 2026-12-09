"use client"

import { cartNeedsShipping } from "@lib/util/needs-shipping"
import {
  cartNeedsVoucherSetup,
  GIFT_VOUCHER_SETUP_ID,
} from "@lib/util/gift-voucher-setup"
import { convertToLocale } from "@lib/util/money"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import DiscountCode from "@modules/checkout/components/discount-code"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import type { HttpTypes } from "@medusajs/types"

import { ShippingNotChosen } from "@modules/common/components/cart-totals"

import { getCheckoutStep } from "./summary"
import type { ShippingFrom } from "../shipping-from"
import s from "./checkout-bar.module.scss"
import { PLATCE_DPH } from "@lib/util/dph"

/**
 * Celková částka a cesta k pokladně na dosah — jen na svislých telefonech.
 *
 * Na širokém okně stojí souhrn v lepkavém sloupci vedle výpisu, takže je
 * částka i tlačítko pořád na očích. Na telefonu se ten sloupec složí pod výpis
 * a tlačítko skončilo 2101 px od začátku stránky (naměřeno se třemi kusy),
 * tedy přes dvě obrazovky scrollování dolů — a kdo mezitím měnil množství,
 * musel se pro kontrolu částky vracet.
 *
 * Pruh to řeší, aniž by se sahalo na pořadí stránky: výpis zůstává první,
 * protože v košíku se nejdřív kontroluje, co v něm je, a částka se počítá
 * z toho. Souhrn níž si nechává rozpad na dopravu, daně a slevový kód —
 * tady je jen výsledek a tlačítko.
 */
export default function CheckoutBar({
  cart,
  shippingFrom,
}: {
  /* Se slevami, protože pruh nese i zadání kódu — tentýž tvar, jaký chce
     Summary; volající (index.tsx) posílá jeden a týž košík oběma. */
  cart: HttpTypes.StoreCart & {
    promotions: HttpTypes.StorePromotion[]
  }
  /** Nejlevnější doprava, dokud není zvolená („od …") — jako v Summary. */
  shippingFrom?: ShippingFrom | null
}) {
  const shippingChosen =
    (cart.shipping_methods?.length ?? 0) > 0 || !cartNeedsShipping(cart)
  return (
    <div className={s.root} data-shop-nad-klavesnici="skryt">
      {/* Souhrn, který na svislém tabletu stojí místo panelu pod výpisem.
          Řádky jsou popisek vlevo a částka vpravo, jako v tom panelu — jen bez
          slevového kódu, ten se zadává tam a rozbaluje si vlastní pole.
          Ve stylech je celý blok vidět jen na svislém tabletu; na telefon se do
          pruhu nevejde a rozpad tam zůstává v panelu. */}
      <span className={s.breakdown}>
        <span className={s.breakdownHead}>
          <span className={s.breakdownEyebrow}>Souhrn</span>
          {/* Slevový kód sem přišel s celým souhrnem: panel pod výpisem je na
              svislém tabletu skrytý, takže jinde by se kód zadat nedal.
              Rozbalovací pole si komponenta animuje sama a pruh je ukotvený
              dolů, takže mu naroste směrem nahoru. */}
          <DiscountCode cart={cart} layout="inline" />
        </span>
        <span className={s.line}>
          <span>Mezisoučet</span>
          <span>
            {convertToLocale({
              amount: cart.subtotal ?? 0,
              currency_code: cart.currency_code,
            })}
          </span>
        </span>
        <span className={s.line}>
          <span>Doprava</span>
          <span>
            {shippingChosen ? (
              convertToLocale({
                amount: cart.shipping_total ?? 0,
                currency_code: cart.currency_code,
              })
            ) : (
              <ShippingNotChosen
                shippingFrom={shippingFrom}
                currency_code={cart.currency_code}
              />
            )}
          </span>
        </span>
        {/* Jen pro plátce DPH — viz `lib/util/dph.ts`. */}
        {PLATCE_DPH && (
          <span className={s.line}>
            <span>Daně</span>
            <span>
              {convertToLocale({
                amount: cart.tax_total ?? 0,
                currency_code: cart.currency_code,
              })}
            </span>
          </span>
        )}
      </span>

      <span className={s.total}>
        <small>{shippingChosen ? "Celkem" : "Celkem bez dopravy"}</small>
        <strong>
          {convertToLocale({
            amount: cart.total ?? 0,
            currency_code: cart.currency_code,
          })}
        </strong>
      </span>

      {/* Nenastavený dárkový poukaz zamyká i tuhle cestu — pruh je na telefonu
          jediná cesta k pokladně, takže by ji jinak obešel. */}
      {cartNeedsVoucherSetup(cart as never) ? (
        <a
          href={`#${GIFT_VOUCHER_SETUP_ID}`}
          className={s.ctaBlocked}
          data-testid="checkout-bar-blocked"
          /* Stránka jede na Lenisu, takže skok z adresy by se s ním popral —
             odkaz zůstává (funguje bez JS), scroll si vezme Lenis. */
          onClick={(event) => {
            const panel = document.getElementById(GIFT_VOUCHER_SETUP_ID)
            if (!panel) return
            event.preventDefault()
            scrollWithLenis(panel)
          }}
        >
          Nastavit poukaz
        </a>
      ) : (
        <LocalizedClientLink
          href={`/checkout?step=${getCheckoutStep(cart)}`}
          className={s.cta}
          data-testid="checkout-bar-button"
        >
          K pokladně
        </LocalizedClientLink>
      )}
    </div>
  )
}
