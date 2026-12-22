import type { ReactNode } from "react"
import type { CopyBlock } from "@lib/util/site-copy"
import type { FomIcon } from "@modules/store/FomStore/catalogue"

export type FreeShipping = {
  reached: boolean
  /** Kolik chybí (v měně košíku). */
  remaining: number
  /** Hranice dopravy zdarma (v měně košíku). */
  target: number
  /** 0–100. */
  percentage: number
}

export type UpsellProduct = {
  id: string
  handle: string
  title: string
  thumbnail: string | null
  /** Kreslená ikona místo fotky, když výrobek žádnou nemá (jako v obchodě). */
  icon: FomIcon
  /** Naformátovaná nejnižší cena. */
  price: string
  /** Víc variant → „od …". */
  from: boolean
  /** Jediná koupitelná varianta — přidá se rovnou; jinak odkaz na výrobek. */
  variantId: string | null
}

export type CartBlocks = {
  head?: CopyBlock
  free?: CopyBlock
  lines?: CopyBlock
  promo?: CopyBlock
  summary?: CopyBlock
  empty?: CopyBlock
  upsell?: CopyBlock
  account?: CopyBlock
}

/** Věty z administrace › Texty obchodu (ne Studio). */
export type CartNotes = {
  packing?: string
  delivery?: ReactNode
  payments?: ReactNode
  account?: string
}
