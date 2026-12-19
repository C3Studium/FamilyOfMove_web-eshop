"use client"

import {
  clearanceInfo,
  discountFromReference,
  getProductPrice,
} from "@lib/util/get-product-price"
import { convertToLocale } from "@lib/util/money"
import {
  isPriceOnRequest,
} from "@lib/util/price-on-request"
import { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import styles from "./style.module.scss"
import { usePriceReference } from "./use-price-reference"
import { EditableText, useText } from "@c3studium/valecms/texts"
import { packagingPriceCzkOf } from "@lib/util/packaging"

/**
 * Cena na stránce výrobku.
 *
 * ## Sleva (price-list typu „sale") — § 12a ZOS
 *
 * Procento i srovnávací cena se počítají z NEJNIŽŠÍ CENY ZA 30 DNÍ PŘED
 * SLEVOU (historie cen v backendu, `usePriceReference`), ne z běžné ceny.
 * - reference je → „−X %" a věta „Nejnižší cena za 30 dní před slevou: …"
 *   (když historie celých 30 dní nepokrývá: „Nejnižší cena před slevou: …"
 *   s poznámkou — pravdivě, bez tvrzení o 30 dnech);
 * - aktuální cena pod referencí není → žádná sleva se neukazuje;
 * - backend reference nedal → JEN aktuální cena, bez štítku „Sleva" i bez
 *   procenta: samotný štítek by byl oznámením slevy bez předchozí ceny,
 *   a to § 12a ZOS nedovoluje;
 * - než reference dorazí, cena se ukazuje bez slevových údajů.
 *
 * ## Kus s vadou („Poškozené")
 *
 * Jeho cena není sleva, ale cena kusu s vadou — žádné přeškrtnutí, žádné
 * procento, jen „Cena kusu s uvedenou vadou". Popis vady stojí hned nad
 * cenou v rámečku „Poškození" (`details.tsx`), proto se tu neopakuje.
 * Pod tím věta, že odstoupit do 14 dnů jde i u kusu s vadou (§ 1829 OZ),
 * jen vadu, kvůli které je levnější, nelze reklamovat (§ 2167 písm. a) OZ).
 */

const formatAmount = (amount: number, currencyCode: string) =>
  String(convertToLocale({ amount, currency_code: currencyCode }))
    .replace(/czk/i, "")
    .trim()

/** Cena balení výrobku v Kč — viz `packagingPriceCzkOf`. */
const packagingPriceCzk = (product: HttpTypes.StoreProduct): number =>
  packagingPriceCzkOf(product as { metadata?: Record<string, unknown> | null })

export default function ProductPrice({
  product,
  variant,
  className,
}: {
  product: HttpTypes.StoreProduct
  variant?: HttpTypes.StoreProductVariant
  className?: string
  countryCode: string
}) {
  /* Věty z administrace (Právní věci a texty → Texty obchodu). */
  const texty = {
    "produkt.cena_po_domluve": useText("produkt.cena_po_domluve"),
  }
  const { cheapestPrice, variantPrice } = getProductPrice({
    product,
    variantId: variant?.id,
  })

  const selectedPrice = variant ? variantPrice : cheapestPrice
  const calculatedPrice = selectedPrice?.calculated_price
  /* „Cena po domluvě" přebije i cenu, která u variant zůstala — do košíku
     jde za 0 Kč a cenu majitelka pošle po domluvě (lib/util/price-on-request). */
  const priceOnRequest = isPriceOnRequest(product.metadata)
  const hasPrice = !priceOnRequest && calculatedPrice != null
  const isSale = selectedPrice?.price_type === "sale"
  const currencyCode = selectedPrice?.currency_code ?? "czk"
  const clearance = clearanceInfo(product)

  const reference = usePriceReference(
    isSale ? selectedPrice?.variant_id : undefined,
    currencyCode
  )
  const lowest =
    reference.status === "ready" ? reference.reference.lowest_30d : null
  const percent = isSale
    ? discountFromReference(selectedPrice?.calculated_price_number, lowest)
    : null

  const showReference = isSale && percent != null && lowest != null
  const saleName =
    reference.status === "ready" ? reference.reference.sale_name?.trim() || null : null
  const saleStyled = showReference
  const packaging = packagingPriceCzk(product)

  return (
    <div className="product__details__cta__price">
      {/* Nezlomitelná mezera: na 320px se „|" zalamovalo na vlastní řádek. */}
      <div className="product__details__cta__price__main">
        {/* Sleva (18. 11. 2026, vývojář): nahoře název výprodeje (u slevy
            přímo u výrobku „Sleva") a o kolik, pod tím přeškrtnutá
            předchozí cena a nová cena zeleně. */}
        {showReference && (
          <p className="product__saleTag" data-testid="sale-name">
            <span>{saleName ?? "Sleva"}</span>
            <span className="product__priceDiscount">−{percent} %</span>
          </p>
        )}
        <div className="product__priceHeading">
          <p>Cena&nbsp;|</p>
          {showReference && (
            <span
              className="product__priceOriginal product__priceWas"
              data-testid="price-reference"
              data-value={lowest}
              aria-label={`Předchozí cena ${formatAmount(lowest!, currencyCode)}`}
            >
              {formatAmount(lowest!, currencyCode)}
            </span>
          )}
          <span
            className={[
              "product__priceCurrent",
              saleStyled ? "product__priceCurrent--sale" : "",
              !hasPrice ? "product__priceUnavailable" : "",
              className ?? "",
            ].filter(Boolean).join(" ")}
            data-testid="product-price"
            data-value={selectedPrice?.calculated_price_number}
          >
            {hasPrice
              ? String(calculatedPrice).replace(/czk/i, "").trim()
              : priceOnRequest
                ? "Cena po domluvě"
                : "Cena na dotaz"}
          </span>
        </div>

        {/* Cena po domluvě: do košíku za 0 Kč, cena přijde e-mailem. */}
        {priceOnRequest && texty["produkt.cena_po_domluve"] && (
          <p className={styles.line} data-testid="price-on-request-note">
            <span className={styles.note}><EditableText id="produkt.cena_po_domluve" /></span>
          </p>
        )}

        {/* § 12a ZOS: přeškrtnutá cena JE nejnižší cena za 30 dní před
            slevou. Říká se to jen tam, kde to záznam cen celých 30 dní
            dokládá; bez něj se neříká nic (vývojář, 18. 11. 2026). */}
        {showReference && reference.status === "ready" && reference.reference.complete && (
          <p className={styles.line} data-testid="price-reference-note">
            <span className="product__priceOriginalLabel">
              Přeškrtnutá cena je nejnižší cena za 30 dní před slevou.
            </span>
          </p>
        )}

        {clearance && hasPrice && (
          <p className={styles.line} data-testid="clearance-price-note">
            {clearance.damage
              ? "Cena kusu s uvedenou vadou"
              : "Cena kusu s vadou"}
            <span className={styles.note} data-testid="clearance-withdrawal-note">
              I kus s vadou můžete do 14 dnů od převzetí{" "}
              <LocalizedClientLink href="/odstoupeni-od-smlouvy">vrátit</LocalizedClientLink>;
              vadu, kvůli které je levnější, ale reklamovat nelze.
            </span>
          </p>
        )}

        {/* Balné u ceny (§ 1811 odst. 2 OZ, § 12 ZOS — cena včetně všech
            poplatků): ne až v košíku. Částka je ta, kterou server účtuje
            jako položku „Balné" pod výrobkem; v cizí měně ji přepočítá
            kurzem ČNB, proto se tu uvádí v Kč. */}
        {hasPrice && (
          <p className={styles.line} data-testid="product-packaging-price">
            {packaging > 0 ? (
              <>
                + balné{" "}
                <span className={styles.amount} data-value={packaging}>
                  {currencyCode.toLowerCase() === "czk"
                    ? formatAmount(packaging, "czk")
                    : `${packaging.toLocaleString("cs-CZ")} Kč`}
                </span>{" "}
                za kus
                {/* Skryto (16. 11. 2026, vývojář): „+ balné … za kus" stačí.
                <span className={styles.note}>
                  Cena balení je u každého výrobku jiná a účtuje se zvlášť
                  {currencyCode.toLowerCase() === "czk"
                    ? "."
                    : texty["products.price_4"]}
                </span>
                */}
              </>
            ) : (
              <EditableText id="products.price_5" />
            )}
          </p>
        )}
      </div>
    </div>
  )
}
