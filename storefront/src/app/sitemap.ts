import { listNews } from "@lib/data/news"
import { shopFetch } from "@lib/shop-server"
import type { MetadataRoute } from "next"

/**
 * sitemap.xml — dřív tuhle cestu spolkla dynamická routa [countryCode]
 * a vracela HTML. Statické stránky + živý katalog (produkty, kategorie,
 * kolekce) z Medusy; když backend zrovna neodpoví, vrátí se aspoň statická
 * část — rozbitá sitemap nesmí shodit indexaci celého webu.
 */


const STATIC_PATHS = [
  "",
  "/store",
  "/aktuality",
  "/podpora",
  "/dotazy",
  "/doprava-a-platba",
  "/smluvni-podminky",
  "/ochrana-osobnich-udaju",
  "/reklamacni-rad",
  "/reklamacni-protokol",
  "/odstoupeni-od-smlouvy",
  "/cookies",
]

type HandleRow = {
  handle: string | null
  updated_at?: string | null
  thumbnail?: string | null
  images?: { url?: string | null }[] | null
}

/** Fotky výrobku do sitemapy (image sitemap) — hledání obrázků je najde dřív. */
const imagesOf = (row: HandleRow, base: string) => {
  const urls = (row.images ?? []).map((image) => image?.url).filter((url): url is string => Boolean(url))
  if (!urls.length && row.thumbnail) urls.push(row.thumbnail)
  return urls.slice(0, 10).map((url) => new URL(url, base).href)
}

const backendBase = () =>
  (process.env.MEDUSA_BACKEND_URL || process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL || "").replace(/\/$/, "")

async function fetchHandles(path: string, key: string): Promise<HandleRow[]> {
  const base = backendBase()
  const publishableKey = process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY
  if (!base || !publishableKey) {
    return []
  }
  try {
    const res = await shopFetch(`${base}${path}`, {
      headers: { "x-publishable-api-key": publishableKey },
      next: { revalidate: 3600 },
    })
    if (!res.ok) {
      return []
    }
    const body = (await res.json()) as Record<string, HandleRow[]>
    return body[key] ?? []
  } catch {
    return []
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = (process.env.NEXT_PUBLIC_BASE_URL || "https://shop.familyofmove.cz").replace(/\/$/, "")
  // Adresy bez kódu země (middleware přepisuje na /cz/… — lib/util/shop-path).
  const prefix = base
  const now = new Date()

  const entries: MetadataRoute.Sitemap = STATIC_PATHS.map((path) => ({
    url: `${prefix}${path}`,
    lastModified: now,
    changeFrequency: path === "" || path === "/store" ? "daily" : "weekly",
    priority: path === "" ? 1 : path === "/store" ? 0.9 : 0.5,
  }))

  const [products, categories, collections] = await Promise.all([
    fetchHandles("/store/products?limit=1000&fields=handle,updated_at,thumbnail,images.url", "products"),
    fetchHandles("/store/product-categories?limit=100&fields=handle", "product_categories"),
    fetchHandles("/store/collections?limit=100&fields=handle", "collections"),
  ])

  for (const product of products) {
    if (!product.handle) continue
    entries.push({
      url: `${prefix}/products/${product.handle}`,
      lastModified: product.updated_at ? new Date(product.updated_at) : now,
      images: imagesOf(product, base),
      changeFrequency: "weekly",
      priority: 0.8,
    })
  }
  for (const category of categories) {
    if (!category.handle) continue
    entries.push({
      // Kategorie = filtr výpisu (/categories/x přesměruje sem).
      url: `${prefix}/store?k=${encodeURIComponent(category.handle)}`,
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.6,
    })
  }
  // Aktuality (zatím ukázková data v kódu — lib/data/news.ts).
  const news = await listNews({ limit: 500 }).then((r) => r.posts).catch(() => [])
  for (const post of news) {
    entries.push({
      url: `${prefix}/aktuality/${post.slug}`,
      lastModified: new Date(post.date),
      changeFrequency: "monthly",
      priority: 0.6,
    })
  }
  for (const collection of collections) {
    if (!collection.handle) continue
    entries.push({
      url: `${prefix}/collections/${collection.handle}`,
      lastModified: now,
      changeFrequency: "weekly",
      priority: 0.6,
    })
  }

  return entries
}
