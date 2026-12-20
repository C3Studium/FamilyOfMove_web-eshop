/**
 * Záložky stránek nápovědy (prototyp 08: #podpora · #obchodni-podminky ·
 * #gdpr · #cookies · #reklamace · #doprava · #faq) — v obchodě skutečné
 * routy, ne kotvy.
 *
 * Popisky jdou přepsat ve Studiu: blok `podpora.navigace`, položka s popiskem
 * = klíč záložky (`podpora`, `obchodni-podminky`, …), hodnota = text.
 */

export type HelpTab =
  | "podpora"
  | "obchodni-podminky"
  | "gdpr"
  | "cookies"
  | "reklamace"
  | "doprava"
  | "faq"

export type HelpTabDef = {
  key: HelpTab
  /** Krátký popisek v liště. */
  label: string
  /** Celý název (drobečky, titulky). */
  name: string
  href: string
}

export const HELP_TABS: HelpTabDef[] = [
  { key: "podpora", label: "Podpora", name: "Podpora", href: "/podpora" },
  {
    key: "obchodni-podminky",
    label: "Obchodní podmínky",
    name: "Obchodní podmínky",
    href: "/smluvni-podminky",
  },
  { key: "gdpr", label: "GDPR", name: "Ochrana osobních údajů", href: "/ochrana-osobnich-udaju" },
  { key: "cookies", label: "Cookies", name: "Cookies", href: "/cookies" },
  { key: "reklamace", label: "Reklamace", name: "Reklamace", href: "/reklamacni-rad" },
  { key: "doprava", label: "Doprava", name: "Doprava a platba", href: "/doprava-a-platba" },
  { key: "faq", label: "FAQ", name: "Časté otázky", href: "/dotazy" },
]

export const tabHref = (key: HelpTab): string =>
  HELP_TABS.find((tab) => tab.key === key)?.href ?? "/podpora"

/**
 * Záložka podle cesty BEZ kódu země (`/smluvni-podminky/2015-01-01` →
 * `obchodni-podminky`), nebo null, když cesta do nápovědy nepatří.
 */
export const helpTabOf = (path: string): HelpTab | null => {
  const segment = `/${path.split(/[?#]/)[0].split("/").filter(Boolean)[0] ?? ""}`
  return HELP_TABS.find((tab) => tab.href === segment)?.key ?? null
}

/** Stránky bez vlastní záložky, které patří pod jinou. */
const SUBPAGES: Record<string, HelpTab> = {
  "/reklamacni-protokol": "reklamace",
  "/odstoupeni-od-smlouvy": "reklamace",
}

/** Záložka, která svítí na stránce `path` (bez kódu země). */
export const activeHelpTab = (path: string): HelpTab =>
  helpTabOf(path) ?? SUBPAGES[path.replace(/\/+$/, "")] ?? "podpora"

/** Hodnota `data-fom-page` rámu (podpora, dotazy, pravni). */
export const helpPageOf = (tab: HelpTab): string =>
  tab === "podpora" ? "podpora" : tab === "faq" ? "dotazy" : "pravni"
