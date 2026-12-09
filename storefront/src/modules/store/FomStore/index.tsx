/*
 * E-shop Family of Move — výpis produktů (prototyp 04-eshop; telefon a tablet
 * 11-telefon-a-tablet/eshop). Hero s filmovým sliderem, nadpis výpisu, který
 * při scrollu sjede z hera na místo, filtry, mřížka karet.
 *
 * Data: Medusa (celý katalog přes `listStoreCatalogue`, kategorie, ceny, sklad,
 * košík přes `addToCart`). Texty: Studio, stránka `eshop` (`getPageContentFull`).
 *
 * Studio — bloky a položky (label → výchozí text; prázdné = text z kódu):
 *   eshop.hero    items: chip „E-shop", kicker „Merch Family of Move",
 *                 reel.tl „REC · FoM merch", reel.tr „Obchod · 2026",
 *                 hint „Scrolluj k merchi", trust.1 „doprava od 79 Kč",
 *                 trust.2 „vrácení do 30 dnů", tag.buy „Koupit →",
 *                 tag2.small „Taky v e-shopu", tag2.title „Snapback 3D logo\nbatoh · náramky",
 *                 tag2.price „od 49 Kč"
 *   eshop.uvod    title „Merch, co", headline „vydrží" (podtržené);
 *                 items: perex „Mikiny a trička, ve kterých sami trénujeme. Pohodlné do skoku i do města.",
 *                 perex.b „Každý nákup podporuje kroužky a kempy." (tučně),
 *                 drobky.domu „Domů", drobky.eshop „E-shop", drobky.vse „Vše"
 *   eshop.vyhody  items (value = text, note = drobný nadpis):
 *                 doprava „od 79 Kč, na tréninku zdarma" / „Doprava",
 *                 vraceni „Vrácení do 30 dní" / „Velikost nesedí?"
 *   eshop.filtry  items: nadpis „Filtry", zrusit „Zrušit vše", kategorie, cena, barva,
 *                 velikost, dostupnost (názvy skupin), cena.od „Cena od", cena.do „Cena do",
 *                 skladem „Jen skladem", skladem.pozn „Skladem posíláme do 2 pracovních dnů.",
 *                 tip „Mikiny jsou volné, ber svoji obvyklou." / note „Nevíš velikost?",
 *                 zobrazit „Zobrazit" (tlačítko listu: „Zobrazit 12 produktů")
 *   eshop.vypis   items: pocet.vse „Zobrazeny všechny produkty", pocet.z „z {celkem} {produktu}",
 *                 radit „Řadit:", prazdny „Nic takového tu zatím nemáme.\nZkus ubrat filtr.",
 *                 prazdny.tlacitko „Zrušit filtry", chyba „Katalog se teď nepodařilo načíst…",
 *                 chyba.tlacitko „Zkusit znovu", dalsi „Zobrazit další",
 *                 karta: do.kosiku „Do košíku", pridano „Přidáno", chyba (viz výš),
 *                 univerzalni „Univerzální", detail „Zobrazit detail", vybrat „Vybrat provedení",
 *                 cena „cena", cena.od „od", velikost „Velikost", barva „Barva"
 *   eshop.seo     title + body (metadata stránky)
 *
 * Produkt (Medusa) → karta: volba „Barva" (tečky; víc barev = volba barvy),
 * „Velikost" (tlačítka), `metadata.dostupnost` (`skladem` | `objednavka`),
 * `metadata.badge` nebo první tag (štítek), `metadata.pozadi` (podklad karty:
 * zluta | papir | tmava | seda | okrova | piskova), `metadata.ikona` (ilustrace
 * bez fotky: cap | bag | band | stick | voucher | mark).
 *
 * Adresa: `?k=mikiny,tricka` (kategorie), `?barva=cerna`, `?velikost=M`,
 * `?skladem=1`, `?cena=100-500`, `?search=` (hledání v hlavičce), `?sort=newest|price-asc|price-desc`.
 * Starší `?category=` = `?k=`.
 */
import type { CopyBlocks } from "@lib/util/site-copy"
import type { HttpTypes } from "@medusajs/types"
import { FALLBACK_SLIDES, productSlides } from "@modules/home/ShopCta/slides"
import type { FomFilters, ShopCategoryView } from "./catalogue"
import FomStoreClient from "./FomStoreClient"

type Props = {
  countryCode: string
  products: HttpTypes.StoreProduct[]
  categories: (ShopCategoryView & { parentHandle: string | null })[]
  copy: CopyBlocks
  initial: FomFilters
  loadError?: boolean
}

export default function FomStore({ countryCode, products, categories, copy, initial, loadError }: Props) {
  /* Záběry hera: nejnovější výrobky s fotkou (jako výzva na úvodní stránce),
     bez nich záběry z prototypu. */
  const newest = [...products].sort(
    (a, b) => new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime()
  )
  const fromShop = productSlides(newest)
  const slides = fromShop.length ? fromShop : FALLBACK_SLIDES

  return (
    <div data-fom-page="eshop">
      <FomStoreClient
        countryCode={countryCode}
        products={products}
        categories={categories}
        slides={slides}
        initial={initial}
        loadError={loadError}
        blocks={{
          hero: copy["eshop.hero"],
          uvod: copy["eshop.uvod"],
          vyhody: copy["eshop.vyhody"],
          filtry: copy["eshop.filtry"],
          vypis: copy["eshop.vypis"],
        }}
      />
    </div>
  )
}
