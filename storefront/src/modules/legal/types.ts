import type { ReactNode } from "react"

import type { LegalFacts } from "@lib/legal/facts"
import type { LegalDocumentVersion } from "@lib/legal/types"

/** Popisky hlavičky, které nejsou součástí znění dokumentu. */
export type LegalPresentation = {
  /** Štítek v řádku údajů, např. „Pravidla nákupu". */
  eyebrow: string
  /** Ručně psaný doplněk pod nadpisem, např. „Bez drobného písma.". */
  accent: string
}

export type LegalNotice = {
  tone: "upcoming" | "archive" | "future"
  text: string
  link?: { href: string; label: string }
}

export type LegalVersionLink = {
  href: string
  title: string
  description?: string
}

export type LegalPdfLink = {
  href: string
  fileName: string
  bytes: number
}

/** Soubor ze Studia (typ `soubor`) — doplňkový, ne oficiální PDF dokumentu. */
export type LegalExtraFile = {
  href: string
  title: string
  description?: string
  bytes?: number
  /** MIME z knihovny médií — podle něj se pozná PDF od obrázku. */
  mime?: string
}

/** Hotová data dokumentu ze serveru (`legalPageData`) pro stránku v prohlížeči. */
export type LegalPageData = {
  doc: LegalDocumentVersion
  /**
   * Hodnoty `{{údajů}}` — u vydané verze otisk z manifestu PDF, jinak živé
   * z administrace obchodu (`registry.factsFor` na serveru).
   */
  facts: LegalFacts
  presentation: LegalPresentation
  /** „Platné od 15. 10. 2026" — spočítané na serveru z verze. */
  effectiveLabel: string
  /** Prefix země pro interní odkazy v textu (`/cz/...`). */
  countryCode: string
  notices: LegalNotice[]
  pdf: LegalPdfLink | null
  /** Další znění téhož dokumentu (archivní / připravované). */
  versions: LegalVersionLink[]
  files: LegalExtraFile[]
  /**
   * Obsah, který k textu kapitoly přidává stránka (např. živý ceník dopravy).
   * Klíč = `id` kapitoly; vykreslí se na konci jejího těla.
   */
  supplements?: Record<string, ReactNode>
}
