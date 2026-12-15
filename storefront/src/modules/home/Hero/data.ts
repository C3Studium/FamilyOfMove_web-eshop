/**
 * Výchozí texty a data hero — doslova z prototypu (01-hlavni-stranka).
 * Studio je přepisuje; prázdné CMS = tohle.
 */

export const HERO_IMAGE = "/fom/home/hero/hero.jpg"
export const HERO_ALT = "Traceur ve skoku nad betonovými zdmi, parta sedí na zdi proti zapadajícímu slunci"

export const HERO_COPY = {
  title: "Pohyb",
  headline: "Spojuje",
  sub: ["Lidi", "Místa", "Příležitosti"],
  real: "REAL PEOPLE\nREAL SPACES\nREAL PROGRESS",
  welcome: "Vítej zpět",
  resume: "Pokračuj:",
  cta: "Přidej se",
  ctaHref: "#aktivity",
}

export const RAIL_COPY = {
  title: "Rychlý vstup",
  /** Titulek pro vracejícího se návštěvníka. */
  titleReturning: "Kam dnes?",
  keys: "klávesy",
  last: "Naposledy",
}

/** Pět dlaždic rychlého vstupu. `st` = drobný řádek pod názvem. */
export const TILES = [
  { k: "krouzky", t: "Kroužky", st: "12 měst · zápis na jaro otevřen", href: "#aktivita-krouzky" },
  { k: "tabory", t: "Tábory", st: "Léto 2027 · zbývá 14 míst", href: "#aktivita-tabory" },
  { k: "workshopy", t: "Workshopy", st: "Pro veřejnost · školy · firmy", href: "#aktivita-akce" },
  { k: "novinky", t: "Novinky", st: "Nový článek · 24. 11.", href: "/aktuality" },
  { k: "eshop", t: "E-shop", st: "Nová kolekce · mikiny a trička", href: "/store" },
] as const

export type TileKey = (typeof TILES)[number]["k"]

/**
 * Dlaždice 03 bývala „O nás" — text a fotka ze Studia pro ni by teď
 * přepsaly Workshopy, proto se takový starý záznam přeskočí.
 */
export const staleTile = (k: string, value?: string | null) => k === "workshopy" && /o\s*n[aá]s/i.test(value ?? "")

export const TICKER_WORDS = [
  "Real people",
  "Real spaces",
  "Real progress",
  "Kroužky ve 12 městech",
  "Tábory léto 2027",
]

/** Délka jednoho záběru 01/02/03 (ms). */
export const FOCUS_MS = 5600
