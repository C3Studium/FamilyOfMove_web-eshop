import { Metadata } from "next"
import { FOM_SHOP } from "@lib/fom-shop"
import { notFound, permanentRedirect, unstable_rethrow } from "next/navigation"
import type { HttpTypes } from "@medusajs/types"

import { listCategories } from "@lib/data/categories"
import { getCustomerWishlistItems, retrieveCustomer } from "@lib/data/customer"
import { getProductionProfile } from "@lib/data/made-to-order"
import { getBundleProduct, getProductReviews, listProducts } from "@lib/data/products"
import { getRegion, listRegions } from "@lib/data/regions"
import { getPageContentFull } from "@lib/data/site-copy"
import { jsonLdScript, productJsonLd, seoImageOf } from "@lib/seo/product-jsonld"
import { getBaseURL } from "@lib/util/env"
import { asciiHandle, productHandle } from "@lib/util/product-handle"
import type { CopyPage } from "@lib/util/site-copy"
import FomProduct from "@modules/products/FomProduct"
import type { ProductBlocks } from "@modules/products/FomProduct/shared"

type Props = {
  params: Promise<{ countryCode: string; handle: string }>
}

/**
 * Klíč stránky ve Studiu. `produkt` zatím není v `CopyPage` ani ve
 * `valecms.config.ts` (registruje integrátor) — čtení neregistrované stránky
 * vrátí prázdno a stránka jede na textech z kódu. Bloky viz FomProduct/index.tsx.
 */
const PRODUKT_PAGE = "produkt" as Exclude<CopyPage, "global">

const BRAND = "Family of Move"

/* `+variants.allow_backorder`: bez něj přijde `undefined` a z vyprodaného kusu,
   který se dá doobjednat, se stane „Prodáno" — viz `lib/data/products.ts`.
   `*categories`: drobečky a „Mohlo by se hodit" bez stahování všech kategorií. */
const PRODUCT_FIELDS =
  "*bundle, *categories, *variants.calculated_price, +variants.inventory_quantity, +variants.allow_backorder, +variants.metadata, +metadata, +tags"

const RELATED_FIELDS =
  "*variants.calculated_price, +variants.inventory_quantity, +variants.allow_backorder, +metadata"

const RELATED_COUNT = 4

/** Výpadek vedlejších dat (recenze, související…) nesmí shodit stránku. Interní
    chyby Nextu (dynamické čtení cookies, přesměrování) ale musí projít dál. */
const orElse =
  <T,>(fallback: T) =>
  (error: unknown): T => {
    unstable_rethrow(error)
    return fallback
  }

export async function generateStaticParams() {
  try {
    const countryCodes = await listRegions().then((regions) =>
      regions?.map((r) => r.countries?.map((c: { iso_2?: string }) => c.iso_2)).flat()
    )

    if (!countryCodes) {
      return []
    }

    const countryProducts = await Promise.all(
      countryCodes.map(async (country) => {
        const { response } = await listProducts({
          countryCode: country,
          queryParams: { limit: 100, fields: "handle" },
        })
        return { country, products: response.products }
      })
    )

    return countryProducts
      .flatMap((countryData) =>
        countryData.products.map((product) => ({
          countryCode: countryData.country,
          handle: product.handle,
        }))
      )
      .filter((param) => param.handle)
  } catch (error) {
    console.error(
      `Failed to generate static paths for product pages: ${
        error instanceof Error ? error.message : "Unknown error"
      }.`
    )
    return []
  }
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const params = await props.params
  const handle = productHandle(params.handle)
  const region = await getRegion(params.countryCode)

  if (!region) {
    notFound()
  }

  const product = await listProducts({
    countryCode: params.countryCode,
    /* `+metadata`: obchodní API metadata samo nevrací — bez nich by se
       „Fotka pro vyhledávače" z adminu do náhledu odkazu nedostala. */
    queryParams: { handle, fields: "+metadata" },
  }).then(({ response }) => response.products[0])

  /* Nenalezený výrobek řeší stránka (přesměrování ze staré adresy
     s diakritikou, jinak 404) — metadata by ji předběhla vlastním 404. */
  if (!product) {
    return {}
  }

  const description = summarize(product.description || product.subtitle, `${product.title} — merch ${BRAND}.`)
  const seoImage = seoImageOf(product)

  return {
    title: product.title,
    description,
    /* Jedna adresa pro vyhledávač — ne varianty s ?filtry nebo starou diakritikou. */
    // Adresy bez kódu země (middleware, lib/util/shop-path).
    alternates: { canonical: `/products/${product.handle}` },
    openGraph: {
      title: `${product.title} | ${BRAND}`,
      description,
      images: seoImage ? [seoImage] : [],
    },
  }
}

/** Zkrátí text na délku, kterou vyhledávač opravdu ukáže, na hranici slova. */
function summarize(text: string | null | undefined, fallback: string) {
  const clean = text?.replace(/\s+/g, " ").trim()
  if (!clean) return fallback
  if (clean.length <= 160) return clean
  return `${clean.slice(0, 157).replace(/\s+\S*$/, "")}…`
}

type Category = Pick<HttpTypes.StoreProductCategory, "id" | "name" | "handle" | "parent_category_id">

/** Zařazení výrobku: z `product.categories`, jinak (starší backend) ze seznamu kategorií. */
async function categoriesOf(product: HttpTypes.StoreProduct): Promise<Category[]> {
  if (Array.isArray(product.categories)) {
    return product.categories.filter(Boolean) as Category[]
  }
  const all = await listCategories({
    fields: "*products, parent_category_id",
    limit: 100,
  }).catch(orElse([] as HttpTypes.StoreProductCategory[]))
  return all.filter((cat) => Array.isArray(cat.products) && cat.products.some((p) => p.id === product.id))
}

/** „Mohlo by se hodit": stejná kategorie bez otevřeného kusu, doplněno nejnovějšími. */
async function relatedOf(product: HttpTypes.StoreProduct, category: Category | undefined, countryCode: string) {
  const fetchSome = (query: Record<string, unknown>) =>
    listProducts({
      countryCode,
      queryParams: { limit: RELATED_COUNT + 1, fields: RELATED_FIELDS, ...query },
    })
      .then(({ response }) => response.products)
      .catch(orElse([] as HttpTypes.StoreProduct[]))

  const same = category ? await fetchSome({ category_id: [category.id] }) : []
  const picked = same.filter((p) => p.id !== product.id)
  if (picked.length < RELATED_COUNT) {
    const newest = await fetchSome({ order: "-created_at", limit: RELATED_COUNT * 2 })
    for (const p of newest) {
      if (picked.length >= RELATED_COUNT) break
      if (p.id !== product.id && !picked.some((q) => q.id === p.id)) picked.push(p)
    }
  }
  return picked.slice(0, RELATED_COUNT)
}

export default async function ProductPage(props: Props) {
  const params = await props.params
  const countryCode = params.countryCode
  const handle = productHandle(params.handle)
  const region = await getRegion(countryCode)

  if (!region) {
    notFound()
  }

  const product = await listProducts({
    countryCode,
    queryParams: { handle, fields: PRODUCT_FIELDS },
  }).then(({ response }) => response.products[0])

  if (!product) {
    /*
     * Stará adresa s diakritikou (18. 11. 2026): „modelovaný-květináč-…" se
     * opravila na ASCII. Starý odkaz nemá skončit na „Stránka nenalezena".
     */
    const ascii = asciiHandle(handle)
    if (ascii && ascii !== handle) {
      const moved = await listProducts({
        countryCode,
        queryParams: { handle: ascii, fields: "id,handle" },
      }).then(({ response }) => response.products[0])
      if (moved?.handle) {
        permanentRedirect(`/${countryCode}/products/${moved.handle}`)
      }
    }
    notFound()
  }

  const categories = await categoriesOf(product)
  /* Hlavní kategorie = nejhlubší zařazení (drobečky, štítek, JSON-LD). */
  const mainCategory =
    categories.find((cat) => !categories.some((other) => other.parent_category_id === cat.id)) ?? categories[0]

  /* Přihlášení rozhoduje o „Koupit hned" a oblíbených (čte cookies → stránka je dynamická). */
  const customer = await retrieveCustomer()

  const [bundleProduct, reviewsData, related, wishlistItems, productionProfile, copy] = await Promise.all([
    product.bundle
      ? getBundleProduct(product.bundle.id, { currency_code: region.currency_code, region_id: region.id }).catch(
          orElse(null)
        )
      : Promise.resolve(null),
    /* Výpadek recenzí nesmí shodit stránku — jen se nezobrazí. */
    getProductReviews({ productId: product.id, limit: 10, offset: 0 }).catch(orElse(null)),
    relatedOf(product, mainCategory, countryCode),
    getCustomerWishlistItems(),
    /* null u běžného výrobku; panel zakázky se pak nevykreslí. */
    /* FOM: zakázky v e-shopu nejsou (lib/fom-shop.ts) — profil výroby se nečte. */
    FOM_SHOP.madeToOrder ? getProductionProfile(product.id).catch(orElse(null)) : Promise.resolve(null),
    getPageContentFull(PRODUKT_PAGE).catch(orElse({} as Awaited<ReturnType<typeof getPageContentFull>>)),
  ])

  const reviews = {
    reviews: reviewsData?.reviews ?? [],
    average: Number(reviewsData?.average_rating) || 0,
    count: Number(reviewsData?.count) || 0,
  }

  const blocks: ProductBlocks = {
    hlavni: copy["produkt.hlavni"],
    proc: copy["produkt.proc"],
    galerie: copy["produkt.galerie"],
    nakup: copy["produkt.nakup"],
    velikosti: copy["produkt.velikosti"],
    faq: copy["produkt.faq"],
    doprava: copy["produkt.doprava"],
    hlidani: copy["produkt.hlidani"],
    recenze: copy["produkt.recenze"],
    souvisejici: copy["produkt.souvisejici"],
    globalProdukt: copy["global.produkt"],
  }

  /* Cena, dostupnost a obrázky pro Google/Seznam — viz lib/seo/product-jsonld. */
  const structuredData = productJsonLd({
    product,
    countryCode,
    currencyCode: region.currency_code,
    baseUrl: getBaseURL(),
    category: mainCategory?.handle ? { name: mainCategory.name, handle: mainCategory.handle } : null,
    rating: { average: reviews.average, count: reviews.count },
  })

  return (
    <FomProduct
      product={product}
      region={region}
      countryCode={countryCode}
      category={mainCategory?.handle ? { name: mainCategory.name, handle: mainCategory.handle } : null}
      categoryHandles={categories.map((cat) => cat.handle).filter(Boolean)}
      bundle={bundleProduct?.bundle_product}
      wishlistItems={wishlistItems}
      isAuthenticated={Boolean(customer)}
      /* „Koupit hned" potřebuje kam doručit, než přeskočí formulář. */
      hasSavedAddress={(customer?.addresses?.length ?? 0) > 0}
      productionProfile={productionProfile}
      reviews={reviews}
      related={related}
      blocks={blocks}
      jsonLd={structuredData ? jsonLdScript(structuredData) : null}
    />
  )
}
