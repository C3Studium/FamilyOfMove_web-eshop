import { getProductPrice } from "@lib/util/get-product-price"
import { isPriceOnRequest } from "@lib/util/price-on-request"
import type { HttpTypes } from "@medusajs/types"

/**
 * Jeden záběr filmového slideru.
 *
 * `person` = prototyp: ostrá fotka místa + vyříznutá postava před slovem ESHOP.
 * `product` = skutečný výrobek z Medusy: rozmazané místo jako podklad, před
 * slovem fotka výrobku (`thumbnail`). Výřez (průhledné PNG/WebP) stojí volně,
 * neprůhledná fotka se kreslí jako přilepená fotka s bílým okrajem.
 */
export type ShopSlide = {
  kind: "person" | "product"
  /** Fotka místa (vždy lokální). */
  bg: string
  bgW: number
  bgH: number
  /** Výřez postavy / fotka výrobku. */
  cut: string
  cutW: number
  cutH: number
  /** Vodorovný střed záběru na šířku (0–1 šířky plátna). */
  cx: number
  /** Kam míří šipka od cenovky (0–1 obdélníku výřezu). */
  pt: [number, number]
  /** Cenovka: drobný řádek, ručně psaný řádek, cena. */
  k: string
  n: string
  p: string
  /** Popisek „↓ …" pod přepínačem. */
  lab: string
  href: string
}

const DIR = "/fom/home/eshop"

const SCENES = [
  { bg: `${DIR}/s1.jpg`, w: 650, h: 650 },
  { bg: `${DIR}/s2.jpg`, w: 900, h: 873 },
  { bg: `${DIR}/s3.jpg`, w: 729, h: 900 },
  { bg: `${DIR}/s4.jpg`, w: 580, h: 737 },
] as const

/* Prototyp (SLIDES) — názvy a ceny z eshop.familyofmove.cz/obchod. */
export const FALLBACK_SLIDES: ShopSlide[] = [
  {
    kind: "person", bg: SCENES[0].bg, bgW: 650, bgH: 650, cut: `${DIR}/s1_cut.png`, cutW: 650, cutH: 650,
    cx: 0.63, pt: [0.5, 0.41],
    k: "Mikina s kapucí · hipster basic", n: "Černá, přesně tahle", p: "549 Kč",
    lab: "černá mikina s kapucí", href: "/store",
  },
  {
    kind: "person", bg: SCENES[1].bg, bgW: 900, bgH: 873, cut: `${DIR}/s2_cut.png`, cutW: 900, cutH: 873,
    cx: 0.64, pt: [0.46, 0.33],
    k: "Klasické tričko · FoM Camp", n: "Do skoku i do města", p: "199 Kč",
    lab: "tričko fom camp", href: "/store",
  },
  {
    kind: "person", bg: SCENES[2].bg, bgW: 729, bgH: 900, cut: `${DIR}/s3_cut.png`, cutW: 729, cutH: 900,
    cx: 0.66, pt: [0.22, 0.14],
    k: "Tričko · hipster basic", n: "5 barev, nic neškrtí", p: "299 Kč",
    lab: "tričko hipster", href: "/store",
  },
  {
    kind: "person", bg: SCENES[3].bg, bgW: 580, bgH: 737, cut: `${DIR}/s4_cut.png`, cutW: 580, cutH: 737,
    cx: 0.62, pt: [0.55, 0.72],
    k: "Mikina s kapucí · hipster basic", n: "Modrá · červená · černá", p: "549 Kč",
    lab: "mikina s kapucí", href: "/store",
  },
]

const MAX_PRODUCTS = 4

/** Nejnovější výrobky z Medusy jako záběry; prázdné pole = záloha z prototypu. */
export function productSlides(products: HttpTypes.StoreProduct[] | undefined): ShopSlide[] {
  const list = (products ?? [])
    .filter((product) => product?.handle && (product.thumbnail || product.images?.[0]?.url))
    .slice(0, MAX_PRODUCTS)

  return list.map((product, i) => {
    const scene = SCENES[i % SCENES.length]
    const image = (product.thumbnail || product.images?.[0]?.url) as string
    const onRequest = isPriceOnRequest(product.metadata as Record<string, unknown> | null | undefined)
    let price = "Cena na dotaz"
    if (onRequest) price = "Cena po domluvě"
    else {
      try {
        price = getProductPrice({ product }).cheapestPrice?.calculated_price || price
      } catch {
        /* výrobek bez id — zůstane „Cena na dotaz" */
      }
    }
    const kicker =
      product.type?.value || product.collection?.title || product.categories?.[0]?.name || "Nově v e-shopu"
    return {
      kind: "product",
      bg: scene.bg,
      bgW: scene.w,
      bgH: scene.h,
      cut: image,
      cutW: 540,
      cutH: 540,
      cx: 0.63,
      pt: [0.5, 0.42],
      k: kicker,
      n: product.title ?? "",
      p: price,
      lab: (product.title ?? "").toLocaleLowerCase("cs-CZ"),
      href: `/products/${product.handle}`,
    }
  })
}
