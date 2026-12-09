import { HttpTypes } from "@medusajs/types"

import type {
  NavigationCategory,
  NavigationCollection,
} from "@modules/layout/Navbar/productsButton"

import { listCategories } from "./categories"
import { listCollections } from "./collections"

/* Every visible collection gets a card — a cap here meant a freshly added collection
   silently never appeared in the menu. The flex layout narrows the idle cards to fit.
   Links inside a card are still bounded: the card has fixed height and no scroll, so an
   unbounded list would clip; twelve fills it without overflowing. */
const CATEGORY_LINK_LIMIT = 12
const FALLBACK_IMAGE = "/assets/placeholder.svg"

/**
 * TODO(backend): delete this set — and the `.filter()` that uses it — once the new Medusa
 * admin work is finished and the starter seed data is removed from the catalogue.
 *
 * These four categories ship with the Medusa starter (one demo apparel product each). They
 * are English clothing on a Czech products store, so they must not reach the Produkty menu
 * while they still exist in the backend. This is the only place the catalogue is filtered
 * by hand; when the seed data is gone, this constant becomes dead and should go with it.
 * The demo products themselves are still reachable in /store — that cleanup is backend-side.
 */
const SEED_CATEGORY_HANDLES = new Set(["shirts", "sweatshirts", "pants", "merch"])

/*
 * Pořadí v menu E-shop (16. 11. 2026, vývojář): `metadata.nav_order` (index
 * 0…n), nastavuje se přetažením v adminu Kolekce a kategorie. Bez indexu
 * na konec, podle názvu — nová kolekce tak nikdy nezmizí, jen čeká vzadu.
 */
const navOrder = (metadata: unknown): number => {
  const raw = Number((metadata as Record<string, unknown> | null)?.nav_order)
  return Number.isFinite(raw) ? raw : Number.MAX_SAFE_INTEGER
}
const byNavOrder = <T,>(metaOf: (item: T) => unknown, nameOf: (item: T) => string) =>
  (a: T, b: T) =>
    navOrder(metaOf(a)) - navOrder(metaOf(b)) ||
    nameOf(a).localeCompare(nameOf(b), "cs")

/**
 * Builds the Produkty mega-menu from real catalogue data.
 *
 * Collections are the intended top level: one card per collection, its categories as the
 * links inside. The catalogue currently has no collections, so the top-level categories take
 * the cards instead and their child categories become the links. Either way every card and
 * every link points at a real, populated destination — the menu never invents one.
 */
export const listNavigationCollections = async (): Promise<
  NavigationCollection[]
> => {
  const [collectionResult, categories] = await Promise.all([
    /* `fields` musí vyjmenovat i to, co Medusa vrací ve výchozím stavu: hvězdička
       u relace defaulty nepřepisuje, ale `metadata` mezi nimi NENÍ (defaulty jsou
       id, title, handle, external_id, created_at, updated_at). S pouhým
       "*products" se tedy metadata nikdy nevrátila — a s nimi mizela i fotka
       kolekce nastavená v adminu Rozdělení a očko „skrytá". Stejný seznam už
       používá stránka /store. */
    listCollections({
      fields: "id,title,handle,metadata,*products",
    }).catch(() => ({
      collections: [],
      count: 0,
    })),
    /* Totéž o řádek níž: toCategoryCards se ptá na parent_category_id (aby vzalo
       jen kořenové kategorie) a na category_children (odkazy uvnitř karty) —
       obojí je potřeba vyjmenovat, jinak přijde undefined a záložní menu bez
       kolekcí vypíše i podkategorie jako hlavní karty, každou bez odkazů. */
    listCategories({
      limit: 100,
      fields:
        "id,name,handle,metadata,parent_category_id,*category_children,*products",
    }).catch(() => []),
  ])

  // Kolekce skryté očkem v adminu (metadata.hidden) do menu nepatří; když
  // jsou skryté všechny, menu se poskládá z kategorií jako dřív.
  const visibleCollections = collectionResult.collections.filter(
    (collection) =>
      !(collection.metadata as Record<string, unknown> | null)?.hidden
  )

  const sortedCategories = [...categories].sort(
    byNavOrder((category) => category.metadata, (category) => category.name ?? "")
  )
  return visibleCollections.length
    ? toCollectionCards(
        [...visibleCollections].sort(
          byNavOrder((collection) => collection.metadata, (collection) => collection.title ?? "")
        ),
        sortedCategories
      )
    : toCategoryCards(sortedCategories)
}

function toCollectionCards(
  collections: HttpTypes.StoreCollection[],
  categories: HttpTypes.StoreProductCategory[]
): NavigationCollection[] {
  return collections.map((collection) => {
    const productIds = new Set(collection.products?.map(({ id }) => id) ?? [])
    /* Kategorie kolekce = přiřazené v Rozdělení (`metadata.collection_id`).
       Kategorie BEZ přiřazení se ukáže tam, kde má produkty (starší chování).
       Kategorie přiřazená JINÉ kolekci sem nepatří, i když s ní sdílí produkt
       (zápich v „Zápichy" i „Drobnosti pro radost" ji jinak táhl i do Do bytu). */
    const assignedTo = (category: HttpTypes.StoreProductCategory) =>
      (category.metadata as Record<string, unknown> | null)?.collection_id as
        | string
        | undefined
    const ownCategories = categories.filter((category) =>
      assignedTo(category)
        ? assignedTo(category) === collection.id
        : category.products?.some(({ id }) => productIds.has(id))
    )
    // Počet = vlastní produkty kolekce ∪ produkty jejích kategorií.
    for (const category of ownCategories) {
      for (const product of category.products ?? []) productIds.add(product.id)
    }

    return {
      id: collection.id,
      title: collection.title,
      href: catalogueHref("collection", collection.handle),
      image: imageFor(collection.metadata, collection.products),
      /* Popisek pod jménem kolekce, z panelu „Zobrazit kolekci" v adminu Rozdělení.
         Bydlí u kolekce, ne v CMS: kolekce je katalog, a když se přejmenuje nebo smaže,
         má se s ní hnout i její věta. Prázdný je normální stav — karta pak nese jen jméno. */
      description: subtitleOf(collection.metadata),
      productCount: productIds.size,
      categories: ownCategories
        .slice(0, CATEGORY_LINK_LIMIT)
        .map(toNavigationCategory),
    }
  })
}

function toCategoryCards(
  categories: HttpTypes.StoreProductCategory[]
): NavigationCollection[] {
  return categories
    .filter((category) => !category.parent_category_id)
    .filter((category) => !SEED_CATEGORY_HANDLES.has(category.handle ?? ""))
    // A card the customer can open onto an empty grid is a dead end, not a destination.
    .filter((category) => (category.products?.length ?? 0) > 0)
    .map((category) => ({
      id: category.id,
      title: category.name,
      href: catalogueHref("category", category.handle),
      image: imageFor(category.metadata, category.products),
      /* Táž `metadata.subtitle` jako u kolekcí — tahle větev nastupuje, když katalog
         žádné kolekce nemá a karty vezmou kategorie. */
      description: subtitleOf(category.metadata),
      productCount: category.products?.length ?? 0,
      /* Podkategorie v pořadí z adminu — metadata čteme z plného seznamu,
         vnořené děti je nemusí nést. */
      categories: [...(category.category_children ?? [])]
        .sort(
          byNavOrder(
            (child) => categories.find((full) => full.id === child.id)?.metadata ?? child.metadata,
            (child) => child.name ?? ""
          )
        )
        .slice(0, CATEGORY_LINK_LIMIT)
        .map(toNavigationCategory),
    }))
}

function toNavigationCategory(
  category: HttpTypes.StoreProductCategory
): NavigationCategory {
  return {
    id: category.id,
    name: category.name,
    href: catalogueHref("category", category.handle),
  }
}

/**
 * `/store` filters on `?category=` and `?collection=` by handle, and resolves each against a
 * different backend lookup — so the parameter has to match what the entry actually is.
 */
function catalogueHref(
  kind: "category" | "collection",
  handle: string | null | undefined
) {
  return handle ? `/store?${kind}=${encodeURIComponent(handle)}` : "/store"
}

/** `metadata.subtitle` — jedna věta pod jménem kolekce, nebo prázdno. */
function subtitleOf(metadata: Record<string, unknown> | null | undefined): string {
  const value = metadata?.subtitle
  return typeof value === "string" ? value.trim() : ""
}

/** An editor-set `metadata.image` wins; otherwise the first product that has a thumbnail. */
function imageFor(
  metadata: Record<string, unknown> | null | undefined,
  products: HttpTypes.StoreProduct[] | undefined
) {
  const editorImage = metadata?.image

  if (typeof editorImage === "string" && editorImage) {
    return editorImage
  }

  return products?.find((product) => product.thumbnail)?.thumbnail ?? FALLBACK_IMAGE
}
