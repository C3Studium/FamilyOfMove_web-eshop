/**
 * Adresy obchodu BEZ kódu země (2. 12. 2026 — Family of Move je jen český).
 *
 * Aplikace dál žije ve složce `app/[countryCode]` (region Medusy, ceny, košík
 * se řídí parametrem `countryCode`), ale ven se kód nepíše: middleware vnitřně
 * přepíše `/store` → `/cz/store` a starou adresu `/cz/store` trvale (308)
 * přesměruje na `/store`. `useParams().countryCode` je proto pořád „cz";
 * `usePathname()` vrací adresu, kterou vidí návštěvník — BEZ kódu.
 *
 * Bez importů — čte to i middleware (Edge).
 */

/** Jediný trh obchodu (kód regionu Medusy, malými písmeny). */
export const SHOP_COUNTRY = (process.env.NEXT_PUBLIC_DEFAULT_REGION || "cz").toLowerCase()

/** Cesta, jak ji vidí návštěvník: `"/store"` → `"/store"`, `""` → `"/"`. */
export const shopHref = (path: string): string => {
  if (!path) return "/"
  return path.startsWith("/") || path.startsWith("#") || path.startsWith("?") ? path : `/${path}`
}

/**
 * Cesta bez úvodního kódu země — pro staré adresy (`/cz/store` → `/store`)
 * i pro kód, který dostane vnitřní cestu. `"/cz"` → `"/"`.
 */
export const withoutCountry = (pathname: string): string =>
  pathname.replace(/^\/[a-z]{2}(?=\/|$)/i, "") || "/"
