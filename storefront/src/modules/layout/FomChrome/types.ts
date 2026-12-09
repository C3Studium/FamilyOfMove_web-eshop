import type { CopyBlock } from "@lib/util/site-copy"
import type { FooterDownloads } from "@modules/layout/Footer/legal-downloads"

/** Okna chromu — vždy nejvýš jedno otevřené. */
export type Panel = "menu" | "search" | "acc" | "cart" | "quick" | "faq" | "about" | "activity"

/** Řádek košíku, jak ho kreslí šuplík (spočítaný na serveru z Medusy). */
export type ChromeCartLine = {
  id: string
  /** `product` = výrobek s počtem; `fee` = balné / doběrečné (jen název a cena). */
  kind: "product" | "fee"
  title: string
  handle: string | null
  thumbnail: string | null
  /** „M · Černá" — provedení. */
  variant: string
  quantity: number
  /** Celková cena řádku (v nejmenší jednotce měny, jak ji vrací Medusa). */
  total: number
  /** Strop počtu: co je skladem, nejvýš deset (jako stránka košíku). */
  max: number
  /** Sada odchází celá — viz `removeBundleFromCart`. */
  bundleId: string | null
}

export type ChromeCart = {
  currencyCode: string
  /** Počet kusů bez balného a doběrečného. */
  count: number
  total: number
  lines: ChromeCartLine[]
  /** Doprava zdarma — `null`, když ji ceník dopravy nemá. */
  freeShipping: { remaining: number; percentage: number; reached: boolean } | null
}

export type ChromeFaq = {
  q: string
  a: string
  /** Kategorie otázky (štítek vpravo v řádku). */
  tag: string
  /** Dokument ve Studiu (`editableDoc`) — jen v náhledu. */
  docId: string | null
  docType: string | null
}

export type ChromeMerchant = {
  name: string
  address: string
  registrationNumber: string
}

export type ChromeData = {
  cart: ChromeCart | null
  /** `null` = nepřihlášený. */
  customer: { name: string } | null
  faq: ChromeFaq[]
  merchant: ChromeMerchant
  downloads?: FooterDownloads
  blocks: {
    nav?: CopyBlock
    quick?: CopyBlock
    faq?: CopyBlock
    footer?: CopyBlock
    cart?: CopyBlock
    search?: CopyBlock
    socials?: CopyBlock
  }
}
