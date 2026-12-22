/*
 * Výpis e-shopu FoM — data karet a filtrů odvozená z produktů Medusy.
 *
 * Čistý modul (klient i server). Katalog drží Medusa; tady se z produktu jen
 * čte, co karta a filtry prototypu (04-eshop) potřebují: barvy z volby „Barva",
 * velikosti z volby „Velikost", dostupnost (`metadata.dostupnost` + sklad),
 * štítek (`metadata.badge` / první tag), barva podkladu karty a ikona pro
 * výrobek bez fotky.
 */
import { COMMISSION_CATEGORY_HANDLE } from "@lib/util/commission"
import { FOM_SHOP } from "@lib/fom-shop"
import {
  availabilityLabel,
  isPurchasable,
  productAvailability,
} from "@lib/util/availability"
import { getProductPrice } from "@lib/util/get-product-price"
import type { HttpTypes } from "@medusajs/types"

/* ── barvy (data, ne styl: hodnota volby „Barva" → tečka na kartě) ─────────── */

/** Barvy z prototypu (COLORS). Klíč = název bez diakritiky, malými. */
export const COLORS: Record<string, { label: string; hex: string }> = {
  cerna: { label: "Černá", hex: "#151515" },
  bila: { label: "Bílá", hex: "#F4F1EA" },
  seda: { label: "Šedá", hex: "#9a958c" },
  modra: { label: "Modrá", hex: "#2b4c8c" },
  cervena: { label: "Červená", hex: "#b8312f" },
  zluta: { label: "Žlutá", hex: "#FDF202" },
  bezova: { label: "Béžová", hex: "#d8c7a8" },
  zelena: { label: "Zelená", hex: "#2f9a48" },
  limetkova: { label: "Limetková", hex: "#c6e83a" },
  oranzova: { label: "Oranžová", hex: "#ee7a25" },
  fialova: { label: "Fialová", hex: "#6a3fa0" },
  ruzova: { label: "Růžová", hex: "#e58bb0" },
  hneda: { label: "Hnědá", hex: "#6e4a2f" },
  khaki: { label: "Khaki", hex: "#7d7a4f" },
  "svetle modra": { label: "Světle modrá", hex: "#4fb3e0" },
  "tmave modra": { label: "Tmavě modrá", hex: "#1c2b4f" },
  "tmave cervena": { label: "Tmavě červená", hex: "#7e1f24" },
  "tmave seda": { label: "Tmavě šedá", hex: "#4a4743" },
  "svetle seda": { label: "Světle šedá", hex: "#c9c5bd" },
}

/** Tečka „Skladem" (zelená) — v paletě FoM zelená není, proto data tady. */
export const STOCK_DOT_OK = "#3d9a4f"

export const fold = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim()

export type FomColor = { key: string; label: string; hex: string | null }

const colorOf = (value: string): FomColor => {
  const key = fold(value)
  const known = COLORS[key]
  return { key, label: known?.label ?? value.trim(), hex: known?.hex ?? null }
}

/* ── velikosti ─────────────────────────────────────────────────────────────── */

const SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "3XL", "XXXL", "4XL"]
const UNIVERSAL = /^(uni|univerzal|univerzalni|one size|os)$/i

export const sortSizes = (sizes: string[]) =>
  [...sizes].sort((a, b) => {
    const ia = SIZE_ORDER.indexOf(a.toUpperCase())
    const ib = SIZE_ORDER.indexOf(b.toUpperCase())
    if (ia >= 0 && ib >= 0) return ia - ib
    if (ia >= 0) return -1
    if (ib >= 0) return 1
    const na = parseFloat(a)
    const nb = parseFloat(b)
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb
    return a.localeCompare(b, "cs")
  })

/* ── podklad karty, ikony ──────────────────────────────────────────────────── */

export type Tone = "acid" | "paper" | "dark" | "stone" | "ball" | "sand"

/* Pořadí podkladů z prototypu (CATALOG[].bg) — opakuje se po dvanácti. */
const TONE_CYCLE: Tone[] = ["acid", "paper", "dark", "stone", "stone", "ball", "paper", "sand", "dark", "sand", "stone", "acid"]

/* `metadata.pozadi` smí podklad určit ručně (česky i klíčem). */
const TONE_ALIASES: Record<string, Tone> = {
  acid: "acid", zluta: "acid", zluty: "acid",
  paper: "paper", papir: "paper", bila: "paper",
  dark: "dark", tmava: "dark", cerna: "dark",
  stone: "stone", seda: "stone", sedy: "stone",
  ball: "ball", okrova: "ball", oranzova: "ball",
  sand: "sand", piskova: "sand", bezova: "sand",
}

export type FomIcon = "cap" | "bag" | "band" | "stick" | "voucher" | "mark"

const ICONS: FomIcon[] = ["cap", "bag", "band", "stick", "voucher", "mark"]

/** Kreslená ikona výrobku bez fotky — mřížka obchodu i „Přihoď k tomu" v košíku. */
export const iconOf = (product: HttpTypes.StoreProduct, handles: string[]): FomIcon => {
  const meta = (product.metadata ?? {}) as Record<string, unknown>
  const own = typeof meta.ikona === "string" ? (meta.ikona as FomIcon) : null
  if (own && ICONS.includes(own)) return own
  const text = fold(`${product.title ?? ""} ${product.handle ?? ""}`)
  if (/snapback|ksiltov|cepic|kulich|cap/.test(text)) return "cap"
  if (/batoh|task|vak|bag/.test(text)) return "bag"
  if (/naramk|naramek/.test(text)) return "band"
  if (/samolep|nalepk|sticker/.test(text)) return "stick"
  if (/poukaz|voucher/.test(text) || meta.voucher_custom_amount) return "voucher"
  if (handles.includes("poukazy")) return "voucher"
  if (handles.includes("doplnky")) return "cap"
  return "mark"
}

/* ── dostupnost ────────────────────────────────────────────────────────────── */

export type Stock = "skladem" | "objednavka" | "posledni" | "prodano"

export const STOCK_LABEL: Record<Stock, string> = {
  skladem: availabilityLabel["in-stock"],
  objednavka: availabilityLabel["made-to-order"],
  posledni: availabilityLabel["last-one"],
  prodano: availabilityLabel["sold-out"],
}

/**
 * Co karta řekne o dostupnosti. Sklad z Medusy má přednost: co nejde koupit,
 * je „Prodáno", ať v `metadata.dostupnost` stojí cokoli. Jinak rozhoduje ruční
 * `metadata.dostupnost` (`skladem` | `objednavka`) a bez ní sklad variant.
 */
export const stockOf = (product: HttpTypes.StoreProduct): Stock => {
  const availability = productAvailability(product)
  if (!isPurchasable(availability)) return "prodano"
  const own = (product.metadata as Record<string, unknown> | null)?.dostupnost
  if (own === "skladem" || own === "objednavka") return own
  if (availability === "last-one") return "posledni"
  return availability === "in-stock" ? "skladem" : "objednavka"
}

/* ── pohled na produkt ─────────────────────────────────────────────────────── */

export type ProductView = {
  id: string
  handle: string
  title: string
  /** Pořadové číslo v katalogu (01, 02…) — velká číslice v podkladu karty. */
  n: string
  tone: Tone
  image: string | null
  /** Neprůhledná fotka (JPG) se kreslí do natrženého podkladu, výřez (PNG/WebP) stojí volně. */
  photo: boolean
  icon: FomIcon
  categoryHandles: string[]
  categoryName: string
  colors: FomColor[]
  colorOptionId: string | null
  sizes: string[]
  sizeOptionId: string | null
  stock: Stock
  price: number | null
  /** Varianty mají různé ceny → „od". */
  priceFrom: boolean
  badge: { text: string; yellow: boolean } | null
  description: string
  madeToOrder: boolean
}

const optionBy = (product: HttpTypes.StoreProduct, re: RegExp) =>
  (product.options ?? []).find((option) => re.test(fold(option.title ?? ""))) ?? null

const SIZE_RE = /^(velikost|velikosti|size)$/
const COLOR_RE = /^(barva|barvy|color|colour)$/

export const sizeOptionOf = (product: HttpTypes.StoreProduct) => optionBy(product, SIZE_RE)
export const colorOptionOf = (product: HttpTypes.StoreProduct) => optionBy(product, COLOR_RE)

const valuesOf = (option: HttpTypes.StoreProductOption | null) => {
  const out: string[] = []
  for (const value of option?.values ?? []) {
    const v = value.value?.trim()
    if (v && !out.includes(v)) out.push(v)
  }
  return out
}

/* Barvy produktu bez volby „Barva": `metadata.barvy` / `metadata.barva`
   („Černá, Bílá"), jinak podtitul, pokud je to čistě výčet známých barev. */
const listedColors = (product: HttpTypes.StoreProduct): string[] => {
  const meta = (product.metadata ?? {}) as Record<string, unknown>
  const raw = [meta.barvy, meta.barva].find((v) => typeof v === "string" && v.trim()) as string | undefined
  const split = (s: string) => s.split(/[,·/|]+/).map((x) => x.trim()).filter(Boolean)
  if (raw) return split(raw)
  const sub = product.subtitle?.trim()
  if (sub) {
    const parts = split(sub)
    if (parts.length && parts.every((p) => COLORS[fold(p)])) return parts
  }
  return []
}

const stripHtml = (html?: string | null) =>
  (html ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim()

const badgeOf = (product: HttpTypes.StoreProduct) => {
  const meta = (product.metadata ?? {}) as Record<string, unknown>
  const text =
    (typeof meta.badge === "string" && meta.badge.trim()) || product.tags?.[0]?.value?.trim() || ""
  return text ? { text, yellow: /novink/.test(fold(text)) } : null
}

const priceOf = (product: HttpTypes.StoreProduct) => {
  try {
    const { cheapestPrice } = getProductPrice({ product })
    const prices = (product.variants ?? [])
      .map((v) => (v as { calculated_price?: { calculated_amount?: number } }).calculated_price?.calculated_amount)
      .filter((p): p is number => typeof p === "number")
    return {
      price: typeof cheapestPrice?.calculated_price_number === "number" ? cheapestPrice.calculated_price_number : null,
      from: prices.length > 1 && Math.max(...prices) !== Math.min(...prices),
    }
  } catch {
    return { price: null, from: false }
  }
}

/** Handle kategorií produktu včetně nadřazených (dětská kategorie patří i pod rodiče). */
const categoryHandlesOf = (
  product: HttpTypes.StoreProduct,
  parentOf: Map<string, string | null>
) => {
  const out: string[] = []
  for (const category of product.categories ?? []) {
    let handle: string | null | undefined = category.handle
    let guard = 0
    while (handle && guard++ < 6) {
      if (!out.includes(handle)) out.push(handle)
      handle = parentOf.get(handle) ?? null
    }
  }
  return out
}

export type ShopCategoryView = { id: string; handle: string; name: string }

export function buildViews(
  products: HttpTypes.StoreProduct[],
  categories: (ShopCategoryView & { parentHandle?: string | null })[]
): ProductView[] {
  const parentOf = new Map(categories.map((c) => [c.handle, c.parentHandle ?? null]))
  const nameOf = new Map(categories.map((c) => [c.handle, c.name]))

  return products.map((product, index) => {
    const meta = (product.metadata ?? {}) as Record<string, unknown>
    const handles = categoryHandlesOf(product, parentOf)
    const colorOption = colorOptionOf(product)
    const sizeOption = sizeOptionOf(product)
    const colorValues = colorOption ? valuesOf(colorOption) : listedColors(product)
    const sizes = sortSizes(valuesOf(sizeOption).filter((s) => !UNIVERSAL.test(fold(s))))
    const image = product.thumbnail || product.images?.[0]?.url || null
    const toneKey = typeof meta.pozadi === "string" ? TONE_ALIASES[fold(meta.pozadi)] : undefined
    const { price, from } = priceOf(product)
    const first = product.categories?.[0]

    return {
      id: product.id,
      handle: product.handle ?? product.id,
      title: product.title ?? "",
      n: String(index + 1).padStart(2, "0"),
      tone: toneKey ?? TONE_CYCLE[index % TONE_CYCLE.length],
      image,
      photo: Boolean(image && /\.jpe?g(\?|$)/i.test(image)),
      icon: iconOf(product, handles),
      categoryHandles: handles,
      categoryName: (first?.handle && nameOf.get(first.handle)) || first?.name || product.type?.value || "",
      colors: colorValues.map(colorOf),
      colorOptionId: colorOption && colorValues.length > 1 ? colorOption.id : null,
      sizes,
      sizeOptionId: sizeOption && sizes.length > 0 ? sizeOption.id : null,
      stock: stockOf(product),
      price,
      priceFrom: from,
      badge: badgeOf(product),
      description: stripHtml(product.description) || product.subtitle?.trim() || "",
      madeToOrder:
        FOM_SHOP.madeToOrder &&
        (meta.made_to_order === true ||
          (product.categories ?? []).some((c) => c?.handle === COMMISSION_CATEGORY_HANDLE)),
    }
  })
}

/* ── filtry ────────────────────────────────────────────────────────────────── */

export type SortKey = "rec" | "new" | "asc" | "desc"

/** Řazení prototypu → řazení katalogu (`filterCatalogue`) a hodnota v adrese. */
export const SORTS: { key: SortKey; label: string; catalogue: string; url: string | null }[] = [
  { key: "rec", label: "Doporučené", catalogue: "featured", url: null },
  { key: "new", label: "Nejnovější", catalogue: "newest", url: "newest" },
  { key: "asc", label: "Od nejlevnějších", catalogue: "price-asc", url: "price-asc" },
  { key: "desc", label: "Od nejdražších", catalogue: "price-desc", url: "price-desc" },
]

export const sortFromUrl = (value?: string | null): SortKey =>
  SORTS.find((s) => s.url === value || s.key === value)?.key ?? "rec"

export type FomFilters = {
  /** Handle kategorií (`?k=mikiny,tricka`). */
  k: string[]
  /** Klíče barev (`?barva=cerna`). */
  c: string[]
  /** Velikosti (`?velikost=M`). */
  s: string[]
  /** Jen skladem (`?skladem=1`). */
  a: boolean
  /** Cena od–do (`?cena=100-500`); `null` = bez meze. */
  pmin: number | null
  pmax: number | null
  /** Hledání (`?search=`, z hledání v hlavičce). */
  q: string
  sort: SortKey
}

export const EMPTY_FILTERS: FomFilters = { k: [], c: [], s: [], a: false, pmin: null, pmax: null, q: "", sort: "rec" }

type Params = Record<string, string | string[] | undefined>

const list = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value.join(",") : value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean)

/** Filtry z adresy. `category` je starší název pro `k` (záložky, staré odkazy). */
export function filtersFromParams(params: Params): FomFilters {
  const one = (key: string) => {
    const v = params[key]
    return (Array.isArray(v) ? v[0] : v) ?? ""
  }
  const price = one("cena").match(/^(\d*)-(\d*)$/)
  const num = (v?: string) => (v ? Number(v) : null)
  return {
    k: [...list(params.k), ...list(params.category)].filter((v, i, a) => a.indexOf(v) === i),
    c: list(params.barva).map(fold),
    s: list(params.velikost),
    a: one("skladem") === "1",
    pmin: price ? num(price[1]) : null,
    pmax: price ? num(price[2]) : null,
    q: (one("search") || one("q")).trim(),
    sort: sortFromUrl(one("sort")),
  }
}

/** Filtry do adresy (stejné názvy jako `filtersFromParams`). */
export function filtersToSearch(f: FomFilters, current: URLSearchParams): URLSearchParams {
  const p = new URLSearchParams(current)
  const set = (key: string, value: string | null) => (value ? p.set(key, value) : p.delete(key))
  p.delete("category")
  p.delete("q")
  set("k", f.k.join(",") || null)
  set("barva", f.c.join(",") || null)
  set("velikost", f.s.join(",") || null)
  set("skladem", f.a ? "1" : null)
  set("cena", f.pmin != null || f.pmax != null ? `${f.pmin ?? ""}-${f.pmax ?? ""}` : null)
  set("search", f.q.trim() || null)
  set("sort", SORTS.find((s) => s.key === f.sort)?.url ?? null)
  return p
}

export type FacetGroup = "k" | "c" | "s" | "a" | "p"

/** Prototyp `match(p, skip)` — `skip` = skupina, která se pro počty facet nepočítá. */
export function matches(v: ProductView, f: FomFilters, skip?: FacetGroup): boolean {
  if (skip !== "k" && f.k.length && !v.categoryHandles.some((h) => f.k.includes(h))) return false
  if (skip !== "c" && f.c.length && !v.colors.some((c) => f.c.includes(c.key))) return false
  if (skip !== "s" && f.s.length && !v.sizes.some((s) => f.s.includes(s))) return false
  if (skip !== "a" && f.a && v.stock !== "skladem" && v.stock !== "posledni") return false
  if (skip !== "p" && (f.pmin != null || f.pmax != null)) {
    if (v.price == null) return false
    if (f.pmin != null && v.price < f.pmin) return false
    if (f.pmax != null && v.price > f.pmax) return false
  }
  return true
}

/** Český tvar „produkt / produkty / produktů". */
export const productsWord = (n: number) => (n === 1 ? "produkt" : n >= 2 && n <= 4 ? "produkty" : "produktů")
