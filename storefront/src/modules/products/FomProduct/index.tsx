/*
 * Stránka výrobku Family of Move (prototyp 05-produkt; telefon a tablet
 * 11-telefon-a-tablet/product je tentýž soubor). Vlevo co to je (drobečky,
 * nadpis, popis, hodnocení, „proč", detaily / doprava / vrácení), uprostřed
 * galerie s lightboxem, vpravo nákup (cenovka, barva, velikost s tabulkou,
 * počet, košík, uložit, „Koupit hned", hlídání naskladnění). Pod tím recenze,
 * „Mohlo by se hodit" a lísteček z konce prototypu.
 *
 * Data: Medusa (výrobek, varianty, ceny, sklad, kategorie, balíček, zakázka,
 * recenze, oblíbené). Texty: Studio, stránka `produkt` (`getPageContentFull`),
 * jedna sada pro všechny výrobky. Výrobkové věci (popis, „proč", střih,
 * poznámka u detailu) jdou z metadat výrobku v Medusě, ne ze Studia.
 *
 * Studio — bloky a položky (label → výchozí text; prázdné = text z kódu):
 *   produkt.hlavni       items: drobky.domu „Domů", drobky.eshop „E-shop"
 *   produkt.proc         items: value = jeden bod seznamu „proč"
 *                        (výchozí „Logo, které poznají na každém spotu",
 *                        „Nákup podporuje kroužky a kempy"; přednost má
 *                        `metadata.highlights` výrobku)
 *   produkt.galerie      items: rec „REC · FoM merch", zvetsit „Zvětšit",
 *                        poznamka.stitek „Na tréninku", poznamka.text „Nošeno, prano, tvar drží.",
 *                        detail.stitek „Detail", detail.text „Bílé logo na hrudi"
 *                        (přednost má `metadata.detail_note`), zavrit „Zavřít",
 *                        lightbox.napoveda „Klikni pro přiblížení · táhni pro posun"
 *   produkt.nakup        items: nadpis „Detail", cena „Cena", dph „vč. DPH",
 *                        barva „Barva", velikost „Velikost", tabulka „Tabulka velikostí",
 *                        vyber-velikost „Vyber prosím velikost.", sedi.stitek „Jak sedí?",
 *                        sedi.text „Volný střih — ber svou obvyklou velikost." (přednost
 *                        má `metadata.fit`), pridat „Do košíku", pridavame „Přidáváme…",
 *                        pridano „Přidáno", ulozit „Uložit na později",
 *                        koupit „Koupit hned", koupit.popis „rychlá pokladna na uloženou adresu",
 *                        odeslani „Skladem, odesíláme do 2 pracovních dnů",
 *                        vraceni „Vrácení do 14 dnů", balne „Každý kus balíme zvlášť proti poškození.",
 *                        prodava „Prodává"
 *   produkt.velikosti    headline „Výška / Šířka / Boky / Rukáv" (sloupce, odděl „/");
 *                        items: label = velikost, value = „68 / 52 / 50 / 62" (cm; šířka = v podpaží, boky = šířka přes boky)
 *                        (výchozí S–XXL z prototypu)
 *   produkt.faq          items: detaily „Detaily", doprava „Doprava a doručení",
 *                        doprava.text „Skladem odesíláme do 2 pracovních dnů, doručení obvykle do 1–3 dnů.",
 *                        doprava.odkaz „Doprava a platba →", vraceni „Vrácení a výměna",
 *                        vraceni.odkaz „Jak vrátit zboží →"
 *   produkt.doprava      items: label = způsob, value = cena
 *                        („Osobně na tréninku" zdarma, „Zásilkovna · výdejní místo" 79 Kč,
 *                        „Kurýr na adresu" 119 Kč)
 *   produkt.hlidani      items: stitek „Právě vyprodáno", nadpis „Dej mi vědět, až bude znovu.",
 *                        text „Jakmile budeme mít {kus} znovu skladem, pošleme vám jeden krátký e-mail. Nic víc.",
 *                        tlacitko „Hlídat"
 *   produkt.recenze      items: stitek „Recenze", nadpis „Co říkají ti, co to nosí",
 *                        prazdne „Zatím tu žádná recenze není. Napiš první.", dalsi „Další recenze"
 *   produkt.souvisejici  items: stitek „Ještě", nadpis „Mohlo by se hodit",
 *                        ulice.stitek „Ulice", ulice.text „Tady ji nosíme."
 *   global.produkt       (stávající společný blok) — jen pozvánka ve formuláři recenze
 *
 * V kódu zůstávají právní věty (cena za 30 dní, poučení o odstoupení, zakázka,
 * dobírka, ověřování recenzí — Texty obchodu), tlačítka a hlášky formulářů.
 */
import type { HttpTypes } from "@medusajs/types"
import type { BundleProduct } from "@lib/data/products"
import type { ProductionProfile } from "@lib/util/made-to-order"

import StreetScene from "@modules/street-scene"
import { SCENE_WORDS } from "@modules/street-scene/words"

import type { StoreProductReview } from "../../../types/global"
import ProductView from "./ProductView"
import Related from "./Related"
import Reviews from "./Reviews"
import type { ProductBlocks, ProductCategory } from "./shared"

export type FomProductProps = {
  product: HttpTypes.StoreProduct
  region: HttpTypes.StoreRegion
  countryCode: string
  category: ProductCategory | null
  categoryHandles: string[]
  bundle?: BundleProduct
  wishlistItems: any[]
  isAuthenticated: boolean
  hasSavedAddress: boolean
  productionProfile: ProductionProfile | null
  reviews: { reviews: StoreProductReview[]; average: number; count: number }
  related: HttpTypes.StoreProduct[]
  blocks: ProductBlocks
  /** Hotový JSON-LD (`jsonLdScript`) nebo null. */
  jsonLd: string | null
}

export default function FomProduct({ reviews, related, jsonLd, ...view }: FomProductProps) {
  return (
    <main data-fom-page="produkt">
      {/* Pouliční scéna za stránkou (prototyp fom-product-page) */}
      <StreetScene words={SCENE_WORDS.produkt} />
      {jsonLd && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />}
      <ProductView {...view} rating={{ average: reviews.average, count: reviews.count }} />
      <Reviews
        productId={view.product.id}
        initialReviews={reviews.reviews}
        initialRating={reviews.average}
        initialCount={reviews.count}
        block={view.blocks.recenze}
        texts={view.blocks.globalProdukt}
      />
      <Related products={related} block={view.blocks.souvisejici} />
    </main>
  )
}
