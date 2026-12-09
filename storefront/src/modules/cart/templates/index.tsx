// import CheckoutBar from "./checkout-bar" — pruh vypnut 19. 11. 2026, viz níž
import ItemsTemplate from "./items"
import Summary from "./summary"
import EmptyCartMessage from "../components/empty-cart-message"
import SignInPrompt from "../components/sign-in-prompt"
import CmsText from "@modules/common/components/cms-text"
import { HttpTypes } from "@medusajs/types"
import { itemFieldPath, itemValue } from "@lib/util/site-copy"
import type { CopyBlocks } from "@lib/util/site-copy"

import s from "./index.module.scss"
import { productLines } from "@lib/util/packaging"
import { isMadeToOrderLine } from "@lib/util/commission"
import { listCartShippingMethods } from "@lib/data/fulfillment"
import { listProductionLeadTimes } from "@lib/data/cart"
import { shippingFromOptions } from "../shipping-from"
import { getTexty } from "@lib/data/texty"

/* Zakázkový blok (volba zálohy „Kolik chcete zaplatit hned?" i brief s fotkami)
   do KOŠÍKU NEPATŘÍ — majitelčino přání. Sbírá se až v pokladně (Přehled) a v
   express v kroku doručení. Košík zůstává jen o položkách a souhrnu. */

const CartTemplate = async ({
  cart,
  customer,
  copy,
}: {
  cart: HttpTypes.StoreCart | null
  customer: HttpTypes.StoreCustomer | null
  /** Bloky stránky `kosik` — `kosik.uvod`, `kosik.prazdny`, `kosik.prihlaseni`, `kosik.vypis`. */
  copy?: CopyBlocks
}) => {
  /* Věty z administrace (Právní věci a texty → Texty obchodu). */
  const texty = await getTexty()
  // Kusy zboží — balné a doběrečné do počtu nepatří.
  const itemCount = productLines(cart?.items).reduce((total, item) => total + item.quantity, 0)

  /*
   * Úvod košíku z bloku `kosik.uvod`: nadpis (`title`), věta pod ním (`body`)
   * a dvě položky klíčované popiskem — obočí před počtem kusů (`oboci`)
   * a poznámka nad souhrnem (`souhrn`). Položky, ne pozice v `accent`: CMS
   * z `accent` prázdné položky vyhazuje a druhá by se posunula na místo první.
   * Počet kusů a jeho skloňování drží kód — je to údaj, ne text.
   */
  const intro = copy?.["kosik.uvod"]
  const introTitle = intro?.title?.trim() || "Košík"
  const introEyebrow = itemValue(intro, "oboci")?.trim() || "Váš výběr"
  const introCopy =
    intro?.bodyText?.trim() ||
    texty["kosik.baleni"]
  const secureNote = itemValue(intro, "souhrn")?.trim() || "Bezpečná platba · pečlivé balení"
  const introId = intro?.id ?? null

  /* Kam doručujeme a jak lze zaplatit — nejpozději na začátku objednávky
     (§ 11a zákona o ochraně spotřebitele; právní brief A5, 29. 11. 2026).
     Podle regionu košíku: česká část (Kč), nebo slovenská (EUR), až ji vývojář
     znovu zapne. Věty v administraci › Texty obchodu › Košík. */
  const euroRegion = cart?.region?.currency_code?.toLowerCase() === "eur"
  const deliveryNote = euroRegion ? texty["kosik.doruceni_sk"] : texty["kosik.doruceni_cz"]
  const paymentNote = euroRegion ? texty["kosik.platby_sk"] : texty["kosik.platby_cz"]

  /* „Doprava od …", dokud není zvolená — z možností dopravy pro TENHLE košík
     (jeho měna, jeho omezení křehké/zakázka). Dotaz je v cache „fulfillment"
     a selhání znamená jen odkaz na ceník místo částky. */
  const shippingFrom =
    cart?.items?.length && !(cart.shipping_methods?.length ?? 0)
      ? shippingFromOptions(
          await listCartShippingMethods(cart.id).catch(() => null),
          cart
        )
      : null

  /* Štítek zakázky u položky (audit § 0): záloha % a lhůta z profilu výroby —
     týž údaj jako na stránce produktu a v pokladně. Bez profilu zůstane krátký
     štítek „Na zakázku · nelze vrátit do 14 dnů". */
  const madeToOrderLines = ((cart?.items ?? []) as any[]).filter(isMadeToOrderLine)
  const madeToOrderTerms = madeToOrderLines.length
    ? await listProductionLeadTimes(
        madeToOrderLines.map((item) => ({
          id: item.id,
          product_id: item.product_id,
          variant_id: item.variant_id,
          title: item.product_title ?? item.title,
        }))
      ).catch(() => [])
    : []

  return (
    <>
    <div className={s.root}>
      <div className={s.container} data-testid="cart-container">
        {cart?.items?.length ? (
          <>
            <header className={s.intro}>
              {/* Obočí bez počtu kusů ve vlastním spanu — počet je údaj, ne text. */}
              <p className={s.eyebrow}><CmsText doc={introId} field={itemFieldPath(intro, "oboci")}>{introEyebrow}</CmsText> · {itemCount} {itemCount === 1 ? "kus" : itemCount < 5 ? "kusy" : "kusů"}</p>
              <CmsText as="h1" doc={introId} field="title">{introTitle}</CmsText>
              <CmsText as="p" className={s.introCopy} doc={introId} field="body">{introCopy}</CmsText>
              {(deliveryNote || paymentNote) && (
                <p className={s.deliveryNote} data-testid="cart-delivery-note">
                  {deliveryNote && <strong>{deliveryNote}</strong>}
                  {deliveryNote && paymentNote ? " " : null}
                  {paymentNote}
                </p>
              )}
            </header>
            <div className={s.grid}>
              <div className={s.left}>
              <ItemsTemplate
                cart={cart}
                copy={copy?.["kosik.vypis"]}
                madeToOrderTerms={madeToOrderTerms}
              />
              {/* Nabídka přihlášení až pod výrobky (14. 11. 2026): nahoře je
                  odsouvala dolů, a kdo přišel do košíku, chce nejdřív vidět,
                  co v něm má. */}
              {!customer && <SignInPrompt block={copy?.["kosik.prihlaseni"]} />}
              </div>
              <div className={s.right}>
                <div className={s.sticky}>
                  {cart && cart.region && (
                    <div className={s.summaryBox}>
                      <CmsText as="p" className={s.secureNote} doc={introId} field={itemFieldPath(intro, "souhrn")}>{secureNote}</CmsText>
                      <Summary
                        cart={cart as any}
                        shippingFrom={shippingFrom}
                        copy={copy?.["kosik.vypis"]}
                      />
                    </div>
                  )}
                  {/* Nastavení poukazu se od 31. 10. 2026 kreslí přímo pod
                      jeho řádkem ve výpisu — tady se nevešlo (úzký lepkavý
                      sloupec) a k souhrnu stejně nepatřilo. */}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className={s.emptyWrap}>
            <EmptyCartMessage block={copy?.["kosik.prazdny"]} />
          </div>
        )}
      </div>
    </div>

    {/*
      * Částka a cesta k pokladně na dosah — jen na svislých telefonech, kde se
      * souhrn složí až pod výpis.
      *
      * MIMO `.root`: ten má `overflow: clip`, a ten na rozdíl od `hidden`
      * ořezává i potomky s `position: fixed`. Uvnitř byl pruh vidět jen nahoře
      * a při odrolování dolů zmizel — tedy přesně tam, kde ho je potřeba
      * nejvíc.
      */}
    {/*
      * VYPNUTO 19. 11. 2026 (majitelka z telefonu: „bylo by pro mě přehlednější,
      * kdyby na mě nevyskočila ta lišta s celkovou cenou a nepřekryla položku
      * v košíku, ale kdyby byla prostě až dole pod objednanými výrobky").
      * Souhrn s částkou a tlačítkem k pokladně je na konci stránky pod výpisem
      * na všech zařízeních (index.module.scss: tablet ho už neskrývá).
      * Komponenta zůstává — vrátit jde odkomentováním.
      *
      * {cart?.items?.length ? (
      *   <CheckoutBar cart={cart as any} shippingFrom={shippingFrom} />
      * ) : null}
      */}
    </>
  )
}

export default CartTemplate
