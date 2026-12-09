/**
 * Data a časy aktualit — vždy v pražském čase, ať server i prohlížeč
 * napíšou totéž (počítá se na serveru a klient dostane hotové řetězce).
 */

const TZ = "Europe/Prague"

const DATE = new Intl.DateTimeFormat("cs-CZ", { day: "numeric", month: "numeric", year: "numeric", timeZone: TZ })
const TIME = new Intl.DateTimeFormat("cs-CZ", { hour: "numeric", minute: "2-digit", timeZone: TZ })
const PARTS = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "numeric", weekday: "short", timeZone: TZ })
const DOW: Record<string, string> = { Sun: "NE", Mon: "PO", Tue: "ÚT", Wed: "ST", Thu: "ČT", Fri: "PÁ", Sat: "SO" }

/** „24. 11. 2026" (obyčejné mezery). */
export const formatDate = (iso: string) => DATE.format(new Date(iso)).replace(/\s/g, " ")

/** „14:00". */
export const formatTime = (iso: string) => TIME.format(new Date(iso))

/** Razítko akce na fotce: „13/12" a „SO". */
export function eventStamp(iso: string): { date: string; dow: string } {
  const parts = PARTS.formatToParts(new Date(iso))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ""
  return { date: `${get("day")}/${get("month")}`, dow: DOW[get("weekday")] ?? "" }
}

/** „Písek · Sportovní hala" → město a místo. */
export const splitPlace = (place: string) => {
  const [city, ...rest] = place.split(" · ")
  return { city: city ?? place, spot: rest.join(" · ") || city || place }
}
