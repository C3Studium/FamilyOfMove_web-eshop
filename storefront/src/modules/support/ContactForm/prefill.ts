/**
 * Předvyplnění kontaktního formuláře z adresy.
 *
 *   /podpora?tema=tabory           → téma „Tábory"
 *   /podpora?aktivita=krouzky      → téma „Kroužky a tréninky", předmět „Aktivita: Kroužky"
 *   …&termin=Turnus%202            → předmět „Aktivita: Tábory — Turnus 2"
 *   /podpora?produkt=<handle>      → téma „Objednávka a e-shop", předmět „Výrobek: <název>"
 *   /dotazy?produkt=<handle>       → totéž v rámečku dotazu nad otázkami (cena na dotaz,
 *                                    `inquiryHref` v `@lib/util/price-on-request`)
 *
 * Karty aktivit na úvodní stránce můžou mířit na `/podpora?aktivita=<klíč>#napis-nam`.
 * Bez "use client" — čte to serverová stránka i formulář.
 */

/** Témata formuláře (prototyp 08, `cTopic`). Pořadí je smlouva s `TOPIC_ALIASES`. */
export const DEFAULT_TOPICS = [
  "Objednávka a e-shop",
  "Kroužky a tréninky",
  "Tábory",
  "Platby a pojišťovny",
  "Účet",
  "Workshop nebo vystoupení",
  "Něco jiného",
]

const TOPIC_ALIASES: [string[], number][] = [
  [["eshop", "e-shop", "obchod", "objednavka", "objednavky", "produkt", "vyrobek", "merch"], 0],
  [["krouzky", "krouzek", "treninky", "trenink"], 1],
  [["tabory", "tabor", "kempy", "kemp"], 2],
  [["platby", "platba", "pojistovny", "pojistovna"], 3],
  [["ucet"], 4],
  [["akce", "workshopy", "workshop", "vystoupeni", "vystoupení", "show", "najem", "objednat"], 5],
  [["jine", "ostatni", "komunita", "jamy"], 6],
]

const ACTIVITY_NAMES: Record<string, string> = {
  krouzky: "Kroužky",
  krouzek: "Kroužky",
  kempy: "Kempy",
  kemp: "Kempy",
  tabory: "Tábory",
  tabor: "Tábory",
  treninky: "Tréninky",
  trenink: "Tréninky",
  komunita: "Komunita",
  akce: "Akce",
  workshopy: "Workshopy",
}

export type ContactPrefill = {
  /** Index do seznamu témat. */
  topicIndex?: number
  /** Předmět do hlavičky zprávy a do štítku nad formulářem. */
  subject?: string
}

const norm = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()

const topicFor = (value: string): number | undefined => {
  const key = norm(value)
  return TOPIC_ALIASES.find(([aliases]) => aliases.includes(key))?.[1]
}

const first = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.slice(0, 120) || undefined

export function prefillFrom(
  params: Record<string, string | string[] | undefined>,
  productTitle?: string | null
): ContactPrefill | null {
  const produkt = first(params.produkt)
  const aktivita = first(params.aktivita)
  const tema = first(params.tema)

  if (produkt) {
    return { topicIndex: 0, subject: `Výrobek: ${productTitle?.trim() || produkt}` }
  }
  if (aktivita) {
    const name = ACTIVITY_NAMES[norm(aktivita)] ?? aktivita
    /* `termin` = skupina nebo turnus z okna aktivity („Junior · Po + Čt 17:00–18:30"). */
    const termin = first(params.termin)
    const subject = `Aktivita: ${name}${termin ? ` — ${termin}` : ""}`
    return { topicIndex: topicFor(aktivita) ?? 6, subject }
  }
  if (tema) {
    const index = topicFor(tema)
    return index === undefined ? null : { topicIndex: index }
  }
  return null
}
