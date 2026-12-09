import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { isClearanceProduct } from "../../../../lib/clearance"
import { productLink } from "../../../../lib/storefront-url"
import { getInventoryAlerts } from "../../../../lib/inventory-alerts"
import {
  LINE_QUANTITY_FIELDS,
  lineQuantityOf,
} from "../../../../lib/order-quantity"
import { MADE_TO_ORDER_MODULE } from "../../../../modules/made-to-order"
import type MadeToOrderModuleService from "../../../../modules/made-to-order/service"
import { PRODUCT_REVIEW_MODULE } from "../../../../modules/product-review"
import { WISHLIST_MODULE } from "../../../../modules/wishlist"
import { shippingClassOf } from "../../../../lib/shipping-rates"

/**
 * Produkty — the advanced catalog workbench (admin-advanced-plan.md).
 *
 * Přehled's Produkty tab answers „does the catalog have holes?". This answers
 * „how is each product actually doing?" — one row per product with the five
 * things that otherwise live on five pages: stock (inventory), demand
 * (wishlists), reputation (reviews), sales (last 30 days), and the
 * commission terms (production profile, including the deposit floor the
 * slider stands on).
 *
 * ## Why the deposit floor is here
 *
 * The customer-facing slider (deposit-split.ts) is bounded below by
 * `default_deposit_percentage`. That number is the owner's protection —
 * materials covered before work starts — so the place she reviews her
 * catalog is the place she must see it, per product, not buried in a module
 * nobody opens. Editing goes through the existing
 * `/admin/made-to-order/products/:id` routes; this endpoint only refuses to
 * let the number hide.
 *
 * Stock numbers reuse `getInventoryAlerts`' classification verbatim, because
 * the one time this page and the Zásoby tile computed „low" differently it
 * produced the contradiction that took a day to untangle.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const madeToOrder = req.scope.resolve<MadeToOrderModuleService>(
    MADE_TO_ORDER_MODULE
  )
  const wishlist = req.scope.resolve<any>(WISHLIST_MODULE)
  const reviews = req.scope.resolve<any>(PRODUCT_REVIEW_MODULE)

  /*
   * Default raised from 50 on 2026-08-07. The old default silently truncated: this route
   * counts `kinds` across the whole catalogue but returns only `limit` rows, so a caller
   * that did not ask for a limit got the first 50 products of 86 and a set of counts
   * describing all of them. Balíčky emptied first — bundle products are created after the
   * pieces they contain, so they sort last — and the tab showed "4" above an empty list.
   *
   * A larger default does not make truncation impossible, only unlikely; `count` below is
   * the filtered total so a caller can always tell, and both workbenches now say so.
   */
  // Strop 1000, ne 200: Rozdělení si bere celý katalog naráz (nemá stránkování)
  // a při 266 produktech mu 200 uřízlo konec — kus z konce (třeba poškozený)
  // tam pak „nešel najít". Interní čtení je stejně take: 1000.
  // 19. 11. 2026: produkce má 257 běžných kusů a Produkty+ si bralo 200 —
  // 57 výrobků (Květiny, Zvonková tlačítka…) v seznamu chybělo. Strop 5000.
  const limit = Math.min(Number(req.query.limit) || 200, 5000)
  const offset = Math.max(Number(req.query.offset) || 0, 0)
  const search =
    typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : null

  const since = new Date()
  since.setDate(since.getDate() - 30)

  // Názvy kolekcí podle id — kolekce produktu se odvozují i z jeho kategorií.
  const { data: collectionRows } = await query.graph({
    entity: "product_collection",
    fields: ["id", "title"],
  })
  const collectionTitleById = new Map(
    (collectionRows as any[]).map((collection) => [collection.id, collection.title as string])
  )
  const collectionTitleOf = (id: unknown): string | null =>
    typeof id === "string" ? collectionTitleById.get(id) ?? null : null

  const [productsResult, alerts, profiles, wishlistItems, approvedReviews, recentOrders, bundlesResult] =
    await Promise.all([
      query.graph({
        entity: "product",
        fields: [
          "id",
          "title",
          "handle",
          "status",
          "thumbnail",
          "created_at",
          "metadata",
          "collection.id",
          "collection.title",
          "categories.id",
          "categories.name",
          // Kategorie patří kolekci (`metadata.collection_id`, Rozdělení) —
          // z toho se počítají všechny kolekce produktu (`collections`).
          "categories.metadata",
          "variants.id",
          "variants.title",
          "variants.sku",
          "variants.prices.amount",
          "variants.prices.currency_code",
        ],
        pagination: { take: 5000, skip: 0 },
      }),
      getInventoryAlerts(req.scope),
      madeToOrder.listProductProductionProfiles({} as never) as Promise<any[]>,
      wishlist.listWishlistItems({}) as Promise<any[]>,
      reviews.listReviews({ status: "schváleno" } as never) as Promise<any[]>,
      query.graph({
        entity: "order",
        // Množství přes detail i řádek — výslovné `items.quantity` z
        // query.graph nechodí a „prodáno za 30 dní" bylo tiše 0
        // (lib/order-quantity).
        fields: ["id", "created_at", "items.product_id", ...LINE_QUANTITY_FIELDS],
        filters: { created_at: { $gte: since.toISOString() } } as never,
        pagination: { take: 1000, skip: 0 },
      }),
      query
        .graph({ entity: "bundle", fields: ["id", "title", "product.id"] })
        .catch(() => ({ data: [] as any[] })),
    ])

  // A product IS a bundle when it is some bundle's composite product —
  // that is the thing the customer buys, so that is the thing the Balíčky
  // tab lists.
  const bundleByProduct = new Map<string, { id: string; title: string }>()
  for (const bundle of (bundlesResult.data ?? []) as any[]) {
    const linked = Array.isArray(bundle.product)
      ? bundle.product
      : [bundle.product]
    for (const product of linked) {
      if (product?.id) {
        bundleByProduct.set(product.id, { id: bundle.id, title: bundle.title })
      }
    }
  }

  const products = productsResult.data as any[]

  // Availability per variant, straight from the shared classifier's rows so
  // „low" here is the same „low" as everywhere else.
  const availabilityByVariant = new Map<string, number>()
  const stateByVariant = new Map<string, "low" | "out" | "ok">()
  for (const bucket of ["low", "out", "ok"] as const) {
    for (const row of alerts[bucket]) {
      if (row.variant_id) {
        stateByVariant.set(row.variant_id, bucket)
        availabilityByVariant.set(row.variant_id, row.available ?? 0)
      }
    }
  }

  const profileByProduct = new Map(
    (profiles as any[]).map((profile) => [profile.product_id, profile])
  )

  const wishlistCountByVariant = new Map<string, number>()
  for (const item of wishlistItems as any[]) {
    const key = item.product_variant_id
    wishlistCountByVariant.set(key, (wishlistCountByVariant.get(key) ?? 0) + 1)
  }

  const reviewStats = new Map<string, { count: number; sum: number }>()
  for (const review of approvedReviews as any[]) {
    const entry = reviewStats.get(review.product_id) ?? { count: 0, sum: 0 }
    entry.count += 1
    entry.sum += Number(review.rating) || 0
    reviewStats.set(review.product_id, entry)
  }

  const sold30ByProduct = new Map<string, number>()
  for (const order of recentOrders.data as any[]) {
    for (const item of order.items ?? []) {
      if (!item?.product_id) continue
      sold30ByProduct.set(
        item.product_id,
        (sold30ByProduct.get(item.product_id) ?? 0) + lineQuantityOf(item)
      )
    }
  }

  const rows = products
    .filter(
      (product) =>
        !search ||
        product.title?.toLowerCase().includes(search) ||
        product.handle?.toLowerCase().includes(search)
    )
    .map((product) => {
      const variants = (product.variants ?? []).map((variant: any) => {
        const czk = (variant.prices ?? []).find(
          (price: any) =>
            String(price.currency_code).toLowerCase() === "czk"
        )
        return {
          id: variant.id,
          title: variant.title,
          sku: variant.sku,
          price_czk: czk ? Number(czk.amount) : null,
          available: availabilityByVariant.get(variant.id) ?? null,
          stock_state: stateByVariant.get(variant.id) ?? null,
          wishlist_count: wishlistCountByVariant.get(variant.id) ?? 0,
        }
      })

      const profile = profileByProduct.get(product.id)
      const stats = reviewStats.get(product.id)
      const bundle = bundleByProduct.get(product.id) ?? null
      const clearance = isClearanceProduct(product)
      const kind: "zakazka" | "balicek" | "poskozene" | "bezne" =
        profile?.enabled
          ? "zakazka"
          : bundle
            ? "balicek"
            : clearance
              ? "poskozene"
              : "bezne"
      const totalWishlist = variants.reduce(
        (sum: number, variant: any) => sum + variant.wishlist_count,
        0
      )

      return {
        ...(req.query.expert === "1"
          ? { raw: { ...product, profile: profile ?? null } }
          : {}),
        id: product.id,
        title: product.title,
        handle: product.handle,
        status: product.status,
        kind,
        /* Dobírka is opt-in per product: the carrier collecting cash is a risk she
           takes piece by piece, not a shop-wide setting. Absent metadata means no. */
        // Dobírka výchozí: vypnutá jen výslovným false (12. 10. 2026).
        cod_allowed: (product.metadata as any)?.cod_allowed !== false,
        /* Archived pieces are kept, not deleted — they still own their order history —
           but they leave the shop and the working lists. */
        archived: Boolean((product.metadata as any)?.archived),
        /* Fragile is hers to declare — no dimension or weight implies it. It forces the
           whole basket onto the fragile carriage, so it is the one flag a customer
           cannot override. */
        fragile: Boolean((product.metadata as any)?.fragile),
        /* What the wrapping for this piece costs her: bubble wrap, paper, tape. Added to
           carriage at checkout. Null means „use the shop default". */
        packaging_price:
          typeof (product.metadata as any)?.packaging_price === "number"
            ? ((product.metadata as any).packaging_price as number)
            : null,
        bundle,
        clearance,
        /* Ručně vyloučené ze slevových kódů (přepínač „Bez slev. kódů").
           Čte ho discountable engine; u balíčků se promítá i na komponenty. */
        no_promo: Boolean((product.metadata as any)?.no_promo),
        /* Mrazuvzdorné — sdílené nastavení pro Hromadné změny (19. 11. 2026). */
        frost_resistant: Boolean((product.metadata as any)?.frost_resistant),
        /* Velikost zásilky — podle ní se počítá poštovné (male | velke | poukaz). */
        shipping_class: shippingClassOf(product.metadata as Record<string, unknown> | null),
        // The handshake: what she edits, seen as the customer sees it.
        store_url: product.status === "published" ? productLink(product.handle) : null,
        thumbnail: product.thumbnail,
        collection: product.collection?.title ?? null,
        collection_id: product.collection?.id ?? null,
        /*
         * VŠECHNY kolekce produktu (vývojář 12. 10. 2026): vlastní kolekce +
         * kolekce jeho kategorií. Medusa dovolí produktu jen jednu kolekci,
         * kategorie ale může mít z víc kolekcí — filtr Produkty+ ho pak ukáže
         * pod každou z nich. `category_collections`: kategorie → její kolekce.
         */
        collections: [
          ...new Set(
            [
              product.collection?.title ?? null,
              ...(product.categories ?? []).map((category: any) =>
                collectionTitleOf((category.metadata as any)?.collection_id)
              ),
            ].filter(Boolean) as string[]
          ),
        ],
        category_collections: Object.fromEntries(
          (product.categories ?? []).map((category: any) => [
            category.name,
            collectionTitleOf((category.metadata as any)?.collection_id),
          ])
        ),
        category_refs: (product.categories ?? []).map((category: any) => ({
          id: category.id,
          name: category.name,
        })),
        categories: (product.categories ?? []).map(
          (category: any) => category.name
        ),
        variants,
        sold_30d: sold30ByProduct.get(product.id) ?? 0,
        wishlist_count: totalWishlist,
        review_count: stats?.count ?? 0,
        review_average: stats?.count
          ? Math.round((stats.sum / stats.count) * 10) / 10
          : null,
        production: profile
          ? {
              enabled: profile.enabled,
              deposit_floor_percentage: profile.default_deposit_percentage,
              allow_full_prepayment: profile.allow_full_prepayment !== false,
              production_time_min_days: profile.production_time_min_days,
              production_time_max_days: profile.production_time_max_days,
              specification_required: profile.specification_required,
            }
          : null,
      }
    })

  /*
   * Archived is orthogonal to kind — an archived piece is still a zakázka or a balíček —
   * so it is filtered separately and, by default, *out*. Every tab that asks about kinds
   * is asking about things she is still selling; the archive is somewhere you go on
   * purpose, which is what `archived=1` is for.
   */
  const wantsArchived = req.query.archived === "1"
  const live = rows.filter((row) => row.archived === wantsArchived)

  const kindFilter =
    typeof req.query.kind === "string" ? req.query.kind : null
  const filtered = kindFilter
    ? live.filter((row) => row.kind === kindFilter)
    : live

  const page = filtered.slice(offset, offset + limit)

  res.status(200).json({
    products: page,
    /** The filtered total — compare against `products.length` to detect truncation. */
    count: filtered.length,
    /** Explicit, so a caller never has to infer it from two numbers it forgot to compare. */
    truncated: page.length < filtered.length,
    /* Counted over the live set, not over everything: a badge that included archived
       pieces would send her looking for rows the list deliberately does not show. */
    kinds: {
      bezne: live.filter((row) => row.kind === "bezne").length,
      zakazka: live.filter((row) => row.kind === "zakazka").length,
      balicek: live.filter((row) => row.kind === "balicek").length,
      poskozene: live.filter((row) => row.kind === "poskozene").length,
    },
    archived_count: rows.filter((row) => row.archived).length,
    limit,
    offset,
  })
}
