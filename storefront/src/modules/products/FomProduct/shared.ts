import type { HttpTypes } from "@medusajs/types"
import { convertToLocale } from "@lib/util/money"
import type { CopyBlock } from "@lib/util/site-copy"
import { COLORS } from "@modules/store/FomStore/catalogue"

/**
 * Barvy vzorníku podle názvu hodnoty volby „Barva" (prototyp `COLORS`).
 * Klíč je název bez diakritiky malými písmeny — „Černá" → `cerna`. Jedna
 * tabulka s výpisem e-shopu (`COLORS` ve FomStore/catalogue).
 * Neznámá barva dostane neutrální kolečko a název v popisku.
 */
export const SWATCHES: Record<string, string> = Object.fromEntries(
  Object.entries(COLORS).map(([key, c]) => [key, c.hex])
)

export const fold = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim()

export const swatchOf = (value: string): string | null => SWATCHES[fold(value)] ?? null

export const isColorOption = (title?: string | null) => /barv|colou?r/.test(fold(title ?? ""))
export const isSizeOption = (title?: string | null) => /velikost|size|rozmer/.test(fold(title ?? ""))

export type OptionMap = Record<string, string | undefined>

/** Volby varianty jako `{ option_id: hodnota }`. */
export const optionsOf = (variant?: HttpTypes.StoreProductVariant | null): OptionMap =>
  (variant?.options ?? []).reduce<OptionMap>((acc, option) => {
    const id = option.option_id ?? option.option?.id
    if (id) acc[id] = option.value
    return acc
  }, {})

/** Varianta, která přesně odpovídá zvoleným hodnotám (všechny volby vyplněné). */
export const variantFor = (
  product: HttpTypes.StoreProduct,
  chosen: OptionMap
): HttpTypes.StoreProductVariant | undefined =>
  product.variants?.find((variant) => {
    const own = optionsOf(variant)
    const ids = Object.keys(own)
    return ids.length > 0 && ids.every((id) => chosen[id] === own[id])
  }) ??
  /* Výrobek bez voleb (jediná varianta) — vybraná je vždycky. */
  (product.variants?.length === 1 && !(product.options ?? []).length
    ? product.variants[0]
    : undefined)

export const pad2 = (n: number) => String(n).padStart(2, "0")

/** Cena přes projektový formát (`549,-`, `12,00 €`). */
export const money = (amount: number, currencyCode: string) =>
  String(convertToLocale({ amount, currency_code: currencyCode }))

/** Bloky Studia, které stránka výrobku čte (klíče v `index.tsx`). */
export type ProductBlocks = {
  hlavni?: CopyBlock
  proc?: CopyBlock
  galerie?: CopyBlock
  nakup?: CopyBlock
  velikosti?: CopyBlock
  faq?: CopyBlock
  doprava?: CopyBlock
  hlidani?: CopyBlock
  recenze?: CopyBlock
  souvisejici?: CopyBlock
  /** Starší společný blok stránek výrobku — jde do převzatého formuláře recenzí. */
  globalProdukt?: CopyBlock
}

/** Kategorie pro drobečky a štítek nad nadpisem. */
export type ProductCategory = { name: string; handle: string }

/** Fotka galerie: kdo ji dodal a jak se kreslí. */
export type Shot = {
  url: string
  alt: string
  /** Výřez s průhledností (PNG) — kreslí se na barevném listu, ne přes celou plochu. */
  cut: boolean
}

/** PNG/WebP s průhledností poznáme jen podle přípony — Medusa víc neříká. */
export const looksCutOut = (url: string) => /\.(png|webp|avif|svg)(\?|#|$)/i.test(url)

/** Řádky nadpisu: slova po ~15 znacích, jednopísmenná předložka drží s dalším slovem. */
export const titleLines = (title: string, max = 15): string[] => {
  const words = title.trim().split(/\s+/).filter(Boolean)
  const glued: string[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word.length === 1 && i < words.length - 1) {
      words[i + 1] = `${word} ${words[i + 1]}`
      continue
    }
    glued.push(word)
  }
  const lines: string[] = []
  for (const word of glued) {
    const last = lines[lines.length - 1]
    if (last && (last + " " + word).length <= max) lines[lines.length - 1] = `${last} ${word}`
    else lines.push(word)
  }
  return lines.length ? lines : [title]
}
