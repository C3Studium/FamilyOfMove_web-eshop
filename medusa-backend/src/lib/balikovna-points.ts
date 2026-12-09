/**
 * Výdejní místa Balíkovny k vyhledání na stránce Štítky (30. 11. 2026).
 *
 * Seznam je veřejné API widgetu ČP (`/locations/api/points?type=BALIKOVNY`,
 * 15 890 míst, přenos 0,9 MB, pod sekundu). Hledat neumí — parametr `search`
 * vrací prázdno —, proto se stáhne celý a hledá se tady. Drží se v paměti 12 h;
 * když pošta neodpoví, platí dál poslední stažený.
 *
 * Do podání i na štítek jde `zip` a `name` (viz `adresaPrijemce` v parcel.ts),
 * adresa je jen popisná.
 */
const POINTS_URL = "https://b2c.cpost.cz/locations/api/points?type=BALIKOVNY"
const TIMEOUT_MS = 15_000
const FRESH_MS = 12 * 60 * 60 * 1000

export type BalikovnaPlaceKind = "posta" | "vydejna" | "depo" | "box"
export type BalikovnaPlace = { zip: string; name: string; address: string; kind: BalikovnaPlaceKind }
type IndexedPlace = BalikovnaPlace & { town: string; haystack: string; foldedName: string }

export const foldText = (value: unknown): string =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim()

const kindOf = (subtype: unknown): BalikovnaPlaceKind => {
  const s = String(subtype ?? "").toUpperCase()
  if (s === "POSTA") return "posta"
  if (s === "DEPO") return "depo"
  return s === "BOX" || s === "BBOX" ? "box" : "vydejna"
}

export const indexPoints = (raw: unknown): IndexedPlace[] =>
  (Array.isArray(raw) ? raw : []).flatMap((point: any) => {
    const zip = String(point?.zip ?? "").replace(/\s+/g, "")
    const name = String(point?.name ?? "").trim()
    if (!/^\d{5}$/.test(zip) || !name) return []
    /* „Žižkova třída 270/2, Budějovické Předměstí, 39701, Písek" → PSČ s mezerou. */
    const address = String(point?.address ?? "")
      .replace(/\s+,/g, ",")
      .replace(/\b(\d{3})(\d{2})\b/g, "$1 $2")
      .trim()
    return [
      {
        zip,
        name,
        address,
        kind: kindOf(point?.subtype),
        town: foldText(point?.municipality_name),
        foldedName: foldText(name),
        haystack: foldText(`${zip} ${name} ${String(point?.address ?? "")}`),
      },
    ]
  })

const KIND_ORDER: Record<BalikovnaPlaceKind, number> = { posta: 0, vydejna: 1, depo: 2, box: 3 }

/** Město, ulice, název nebo PSČ (i s mezerou). Přesné město napřed, pak pošty, výdejny, depa, boxy. */
export const searchPoints = (places: IndexedPlace[], query: string, limit = 30): BalikovnaPlace[] => {
  const q = foldText(query).replace(/\b(\d{3})\s+(\d{2})\b/g, "$1$2")
  const words = q.split(/[\s,]+/).filter(Boolean)
  if (q.length < 2) return []
  const score = (place: IndexedPlace) =>
    (place.zip === q ? 0 : place.town === q ? 1 : place.foldedName.startsWith(q) ? 2 : 3) * 10 + KIND_ORDER[place.kind]
  return places
    .filter((place) => words.every((word) => place.haystack.includes(word)))
    .map((place) => ({ place, score: score(place) }))
    .sort((a, b) => a.score - b.score || a.place.name.localeCompare(b.place.name, "cs"))
    .slice(0, limit)
    .map(({ place: { zip, name, address, kind } }) => ({ zip, name, address, kind }))
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>

let cache: { at: number; places: IndexedPlace[] } | null = null
let pending: Promise<IndexedPlace[]> | null = null

export const resetPointsCache = () => {
  cache = null
  pending = null
}

/** Celý seznam; souběžné dotazy čekají na jedno stažení. Bez seznamu vyhodí chybu. */
export const loadPoints = async (
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  now: number = Date.now()
): Promise<IndexedPlace[]> => {
  if (cache && now - cache.at < FRESH_MS) return cache.places
  pending ??= (async () => {
    try {
      const response = await fetchImpl(POINTS_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!response.ok) throw new Error(`Seznam Balíkoven: HTTP ${response.status}`)
      const places = indexPoints(await response.json())
      if (!places.length) throw new Error("Seznam Balíkoven je prázdný")
      cache = { at: now, places }
      return places
    } finally {
      pending = null
    }
  })()
  try {
    return await pending
  } catch (error) {
    if (cache) return cache.places
    throw error
  }
}
