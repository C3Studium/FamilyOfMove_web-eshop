import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

/**
 * Kód výrobku (SKU) u každého prodávaného výrobku (právní brief C1/P7, 29. 11. 2026).
 *
 * GPSR (nařízení (EU) 2023/988, čl. 19) chce u online nabídky údaje, podle
 * kterých jde výrobek identifikovat — obrázek, typ a jiný identifikátor.
 * 213 z 218 živých výrobků SKU nemělo; vývojář: „živým výrobkům SKU doplnit
 * a nechat je v obchodě". Obchod ho ukazuje v bloku „Výrobce" jako „Kód výrobku".
 *
 * Tvar `ES-0001` (jedna varianta) nebo `ES-0001-2` (druhá varianta téhož
 * výrobku). Číslo výrobku jde podle data založení a pokračuje za nejvyšším
 * `ES-…`, které už existuje. Stávající kódy (i ty po starém e-shopu, např.
 * „04-2") se nikdy nepřepisují.
 *
 * Kdo doplňuje: skript `scripts/assign-skus.ts` jednou pro celý katalog
 * a subscriber `product-sku` u každého výrobku, který se zveřejní později.
 */

type VariantLike = { id: string; sku?: string | null }
type ProductLike = { id: string; created_at?: string | Date | null; variants?: VariantLike[] | null }

export type PlannedSku = { productId: string; variantId: string; sku: string }

const SKU_RE = /^ES-(\d+)/i

export const planMissingSkus = (products: ProductLike[], existingSkus: string[]): PlannedSku[] => {
  const taken = new Set(existingSkus.map((sku) => sku.trim().toUpperCase()).filter(Boolean))
  let next = 1
  for (const sku of taken) {
    const match = SKU_RE.exec(sku)
    if (match) next = Math.max(next, Number(match[1]) + 1)
  }
  const isTaken = (number: number) => {
    const base = `ES-${String(number).padStart(4, "0")}`
    for (const sku of taken) if (sku === base || sku.startsWith(`${base}-`)) return true
    return false
  }

  const ordered = [...products].sort(
    (a, b) => new Date(a.created_at ?? 0).getTime() - new Date(b.created_at ?? 0).getTime()
  )
  const plan: PlannedSku[] = []
  for (const product of ordered) {
    const variants = product.variants ?? []
    const missing = variants.filter((variant) => !String(variant.sku ?? "").trim())
    if (!missing.length) continue
    while (isTaken(next)) next++
    const base = `ES-${String(next).padStart(4, "0")}`
    next++
    variants.forEach((variant, index) => {
      if (String(variant.sku ?? "").trim()) return
      const sku = variants.length > 1 ? `${base}-${index + 1}` : base
      taken.add(sku)
      plan.push({ productId: product.id, variantId: variant.id, sku })
    })
  }
  return plan
}

/**
 * Doplní SKU zveřejněným výrobkům (všem, nebo jen vybraným `productIds`).
 * `apply: false` jen spočítá plán.
 */
export const assignMissingSkus = async (
  container: MedusaContainer,
  { productIds, apply }: { productIds?: string[]; apply: boolean }
): Promise<PlannedSku[]> => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: products } = await query.graph({
    entity: "product",
    fields: ["id", "created_at", "status", "variants.id", "variants.sku", "variants.variant_rank", "variants.created_at"],
    filters: productIds?.length ? { id: productIds, status: "published" } : { status: "published" },
  })
  const { data: withSku } = await query.graph({ entity: "product_variant", fields: ["sku"] })
  const sorted = (products as any[]).map((product) => ({
    ...product,
    variants: [...(product.variants ?? [])].sort(
      (a: any, b: any) =>
        (a.variant_rank ?? 0) - (b.variant_rank ?? 0) ||
        new Date(a.created_at ?? 0).getTime() - new Date(b.created_at ?? 0).getTime()
    ),
  }))
  const plan = planMissingSkus(
    sorted,
    (withSku as any[]).map((variant) => String(variant.sku ?? "")).filter(Boolean)
  )
  if (apply && plan.length) {
    const productModule = container.resolve(Modules.PRODUCT)
    for (const row of plan) {
      await productModule.updateProductVariants(row.variantId, { sku: row.sku })
    }
  }
  return plan
}
