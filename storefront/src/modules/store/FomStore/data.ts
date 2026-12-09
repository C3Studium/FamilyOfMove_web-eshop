import "server-only"

/*
 * Data výpisu e-shopu FoM (server): celý katalog a kategorie z Medusy,
 * texty stránky ze Studia.
 */
import { listCategories } from "@lib/data/categories"
import { listStoreCatalogue, type StoreCatalogueFilters } from "@lib/data/products"
import type { CopyPage } from "@lib/util/site-copy"
import type { HttpTypes } from "@medusajs/types"
import type { ShopCategoryView } from "./catalogue"

/**
 * Klíč stránky ve Studiu. `eshop` zatím není v `CopyPage` ani ve
 * `valecms.config.ts` (registruje integrátor) — čtení neregistrované stránky
 * vrátí prázdno a stránka jede na textech z kódu.
 */
export const ESHOP_PAGE = "eshop" as Exclude<CopyPage, "global">

const ALL: StoreCatalogueFilters = {
  categoryId: "",
  collectionId: "",
  isNew: false,
  onSale: false,
  kind: "",
  priceRange: "",
  search: "",
  sort: "featured",
}

/* Strop jednoho dotazu `listStoreCatalogue` je 48 kusů; víc než 20 dávek
   (960 výrobků) by stejně nemělo smysl filtrovat v prohlížeči. */
const BATCH = 48
const MAX_BATCHES = 20

/**
 * Celý katalog v pořadí „Doporučené" (skladem první). `listStoreCatalogue`
 * čte katalog z krátké keše a skládá ho v paměti, takže dávky nestojí další
 * dotazy na backend.
 */
export async function loadCatalogue(countryCode: string): Promise<HttpTypes.StoreProduct[]> {
  const out: HttpTypes.StoreProduct[] = []
  for (let i = 0; i < MAX_BATCHES; i++) {
    const { products, count } = await listStoreCatalogue({ filters: ALL, limit: BATCH, offset: out.length, countryCode })
    out.push(...products)
    if (!products.length || out.length >= count) break
  }
  return out
}

/** Kategorie seřazené podle pořadí v adminu, bez skrytých (`metadata.hidden`). */
export async function loadCategories(): Promise<(ShopCategoryView & { parentHandle: string | null })[]> {
  const raw = await listCategories({
    fields: "id,name,handle,rank,metadata,parent_category_id",
    limit: 100,
  }).catch(() => [] as HttpTypes.StoreProductCategory[])
  const handleOf = new Map(raw.map((c) => [c.id, c.handle]))
  return raw
    .filter((c) => c.handle && !(c.metadata as Record<string, unknown> | null)?.hidden)
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .map((c) => ({
      id: c.id,
      handle: c.handle,
      name: c.name,
      parentHandle: (c.parent_category_id && handleOf.get(c.parent_category_id)) || null,
    }))
}
