import { Metadata } from "next"

import { getPageContentFull, getPageSeo } from "@lib/data/site-copy"
import FomStore from "@modules/store/FomStore"
import { filtersFromParams } from "@modules/store/FomStore/catalogue"
import { ESHOP_PAGE, loadCatalogue, loadCategories } from "@modules/store/FomStore/data"

type StorePageProps = {
  params: Promise<{ countryCode: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

// Titulek a popis z bloku `eshop.seo`; tohle je záloha pro prázdné CMS.
export async function generateMetadata(): Promise<Metadata> {
  return getPageSeo(ESHOP_PAGE, {
    title: "E-shop",
    description:
      "Merch Family of Move — mikiny, trička a doplňky, ve kterých sami trénujeme. Každý nákup podporuje kroužky a kempy.",
  })
}

/**
 * E-shop (prototyp 04-eshop). Katalog se načte celý a filtruje v prohlížeči
 * (barva, velikost, dostupnost Medusa na serveru neumí); filtry jsou v adrese
 * (`?k=tricka`, `?barva=`, `?velikost=`, `?skladem=1`, `?cena=`, `?search=`,
 * `?sort=`), takže odkaz i obnovení stránky nastavení drží.
 * Texty: bloky `eshop.*` — viz `modules/store/FomStore/index.tsx`.
 */
export default async function StorePage({ params, searchParams }: StorePageProps) {
  const [{ countryCode }, query] = await Promise.all([params, searchParams])

  const [catalogue, categories, copy] = await Promise.all([
    // Výpadek backendu = hláška a „Zkusit znovu" místo chybové stránky.
    loadCatalogue(countryCode).then(
      (products) => ({ products, error: false }),
      () => ({ products: [], error: true })
    ),
    loadCategories(),
    // Výpadek CMS = texty z kódu, ne chyba.
    getPageContentFull(ESHOP_PAGE),
  ])

  return (
    <FomStore
      countryCode={countryCode}
      products={catalogue.products}
      categories={categories}
      copy={copy}
      initial={filtersFromParams(query)}
      loadError={catalogue.error}
    />
  )
}
