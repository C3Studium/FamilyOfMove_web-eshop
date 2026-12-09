/**
 * Podpora — výchozí obsah z prototypu 08 (`renderHub`, `TOPICS`).
 * Bez "use client": čte to serverová stránka i klientská sekce.
 */

import type { CopyBlock } from "@lib/util/site-copy"

export type Topic = {
  key: string
  title: string
  desc: string
  href: string
  /** Vnitřek ikony 24×24 (statické SVG z kódu); `.y` = tah barvou míčku. */
  icon: string
  /** Žlutá dlaždice (první v prototypu). */
  yellow: boolean
  /** Pozice položky v bloku `podpora.temata` (anotace), jinak -1. */
  item: number
}

const ICONS: Record<string, string> = {
  faq: '<path d="M8 9a4 4 0 1 1 6 3.5c-1.2.7-2 1.5-2 3"/><circle cx="12" cy="19" r=".6" class="y"/><path class="y" d="M4 4l2 2"/>',
  reklamace: '<path d="M4 12a8 8 0 1 0 2.3-5.6"/><path d="M4 4v4h4"/><path class="y" d="M9 12l2 2 4-4"/>',
  doprava: '<path d="M3 7h12v10H3zM15 10h4l3 3v4h-7z"/><circle cx="7" cy="18" r="1.8"/><circle cx="18" cy="18" r="1.8"/><path class="y" d="M5 10h6"/>',
  "obchodni-podminky": '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/><path class="y" d="M9 12h7M9 16h5"/>',
  gdpr: '<path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z"/><path class="y" d="M9 12l2 2 4-4"/>',
  cookies: '<circle cx="12" cy="12" r="8.5"/><circle cx="9" cy="10" r="1"/><circle cx="14" cy="14" r="1"/><circle class="y" cx="14.5" cy="8.5" r=".8"/><circle cx="9.5" cy="15" r=".6"/>',
  ucet: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4.4 4.3-6.5 8-6.5s7 2.1 8 6.5"/><path class="y" d="M17 4l2-1"/>',
  tabory: '<path d="M3 20L12 4l9 16z"/><path d="M12 4v16"/><path class="y" d="M9 20l3-5 3 5"/>',
}

export const iconFor = (key: string): string => ICONS[key] ?? ICONS.faq

/** [klíč, název, popis, odkaz] — prototyp 1:1, odkazy na routy obchodu. */
const FALLBACK: [string, string, string, string][] = [
  ["faq", "Časté otázky", "Velikosti, omluvy z tréninku, tábory, pojišťovny — odpovědi do minuty.", "/dotazy"],
  ["reklamace", "Reklamace a vrácení", "14 dní na vrácení, 24 měsíců záruka. Formuláře vyplníš tady.", "/reklamacni-rad"],
  ["doprava", "Doprava a platba", "Na tréninku zdarma, Balíkovna, pošta. Karta, převod, dobírka.", "/doprava-a-platba"],
  ["obchodni-podminky", "Obchodní podmínky", "Pravidla e-shopu, kroužků a táborů. Se shrnutím lidsky.", "/smluvni-podminky"],
  ["gdpr", "Ochrana osobních údajů", "Jaké údaje máme, proč, jak dlouho a jaká máš práva.", "/ochrana-osobnich-udaju"],
  ["cookies", "Cookies", "Co si web pamatuje. Nastavení změníš kdykoli.", "/cookies"],
  ["ucet", "Můj účet", "Tréninky, platby, potvrzení pro pojišťovnu na jednom místě.", "/account"],
  ["tabory", "Tábory 2027", "Termíny, ceny, co s sebou a storno podmínky.", "#aktivita-tabory"],
]

/**
 * Dlaždice témat: položky bloku `podpora.temata` (label = klíč ikony,
 * value = název, note = popis, lead = odkaz), jinak prototyp.
 */
export function topicsFrom(block: CopyBlock | undefined): Topic[] {
  const items = block?.items ?? []
  if (!items.length) {
    return FALLBACK.map(([key, title, desc, href], index) => ({
      key,
      title,
      desc,
      href,
      icon: iconFor(key),
      yellow: index === 0,
      item: -1,
    }))
  }
  return items
    .map((item, index) => {
      const key = item.label.trim()
      const base = FALLBACK.find(([fallbackKey]) => fallbackKey === key)
      return {
        key: key || `tema-${index + 1}`,
        title: item.value?.trim() || base?.[1] || "",
        desc: item.note?.trim() || base?.[2] || "",
        href: item.lead?.trim() || base?.[3] || "/podpora",
        icon: iconFor(key),
        yellow: index === 0,
        item: index,
      }
    })
    .filter((topic) => topic.title)
}

/** Rychlá slova pod hledáním (prototyp). Blok `podpora.hledani`, `accent[]`. */
export const FALLBACK_CHIPS = ["vrácení", "omluva z tréninku", "storno tábora", "pojišťovna", "velikost"]
