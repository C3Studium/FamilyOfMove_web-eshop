/*
 * Výzva e-shopu („Přidejte se do klanu") — poslední sekce úvodní stránky před patičkou.
 * Port z prototypu 01-hlavni-stranka (blok `eshop`), kotva `#eshop`.
 *
 * Studio:
 *   copy["index.eshop"] — items (label → value):
 *     chip        „E-shop"
 *     kicker      „Merch Family of Move"
 *     title.1     „Přidejte se"        (1. řádek nadpisu)
 *     title.2     „do"                 (2. řádek před zvýrazněním)
 *     title.hl    „klanu"              (zvýrazněné slovo)
 *     sub         „Buďte součástí našeho týmu i mimo trénink."
 *     sub.b       „Každý nákup podporuje kroužky a kempy." (tučně)
 *     trust.1     „doprava od 79 Kč"
 *     trust.2     „vrácení do 30 dnů"
 *     tag2.small  „Taky v e-shopu"     (žlutá cenovka)
 *     tag2.title  „Snapback 3D logo\nbatoh · náramky" (nový řádek = \n nebo <br>)
 *     tag2.price  „od 49 Kč"
 *   copy["tlacitko.index.eshop"] — CTA, výchozí „Do e-shopu" → /store
 *
 * Záběry: `products` (Medusa, nejnovější první) → až 4 výrobky (název, `thumbnail`,
 * nejlevnější varianta, /products/<handle>). Prázdné pole → záběry z prototypu
 * (vyříznuté postavy v /public/fom/home/eshop, odkazy na /store).
 */
import type { HttpTypes } from "@medusajs/types"
import { button, buttonLabel, type CopyBlocks } from "@lib/util/site-copy"
import ShopCtaClient from "./ShopCtaClient"
import { FALLBACK_SLIDES, productSlides } from "./slides"
import s from "./style.module.scss"

export default function HomeShopCta({
  copy,
  products,
}: {
  copy: CopyBlocks
  products: HttpTypes.StoreProduct[]
}) {
  const fromShop = productSlides(products)
  const slides = fromShop.length ? fromShop : FALLBACK_SLIDES

  return (
    <section id="eshop" className={s.section} aria-labelledby="eshop-title">
      <ShopCtaClient
        block={copy["index.eshop"]}
        cta={button(copy, "index.eshop")}
        ctaLabel={buttonLabel(copy, "index.eshop", "Do e-shopu")}
        slides={slides}
        fallback={FALLBACK_SLIDES}
      />
    </section>
  )
}
