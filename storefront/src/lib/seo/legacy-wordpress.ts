import { LEGACY_CATEGORIES, LEGACY_PRODUCTS } from "./legacy-wordpress-map"

/**
 * Adresy starého webu (WordPress + WooCommerce) na doméně familyofmove.cz.
 *
 * Trvalé přesměrování (301) pošle zákazníka na stejný kus a vyhledávači řekne,
 * že stránka se přestěhovala. Obrázky (/wp-content/uploads) a přihlášení do
 * WordPressu jdou dočasně (307) na starý web, pokud ještě běží
 * (`LEGACY_WORDPRESS_URL`).
 */

export type LegacyRedirect = { location: string; status: 301 | 307 }

/** Stránky a články starého webu (bez lomítek) → cesta v novém obchodě. */
const LEGACY_PAGES: Record<string, string> = {
  shop: "/store",
  obchod: "/store",
  "my-account": "/account",
  "obchodni-podminky": "/smluvni-podminky",
}

const WORDPRESS_FILES = /^\/(wp-content|wp-admin|wp-includes)(\/|$)|^\/wp-login\.php$/

/**
 * Přesměrování pro starou adresu, nebo `null`, když adresa patří novému obchodu.
 *
 * @param pathname cesta z požadavku (bez dotazu)
 * @param region   kód země, pod kterým obchod běží („cz")
 * @param wpOrigin kde dál běží starý WordPress; prázdné = obrázky nepřesměrovávat
 */
export function legacyRedirect(
  pathname: string,
  region: string,
  wpOrigin: string
): LegacyRedirect | null {
  if (WORDPRESS_FILES.test(pathname)) {
    return wpOrigin ? { location: `${wpOrigin.replace(/\/$/, "")}${pathname}`, status: 307 } : null
  }

  let path = pathname
  try {
    path = decodeURIComponent(pathname)
  } catch {
    // osamělé „%" — porovná se, jak přišlo
  }
  const segments = path.toLowerCase().split("/").filter(Boolean)
  const [first, ...rest] = segments
  if (!first) return null

  const target = (to: string): LegacyRedirect => ({
    location: encodeURI(`/${region}${to}`),
    status: 301,
  })

  if ((first === "shop" || first === "produkt") && rest.length) {
    return target(LEGACY_PRODUCTS[rest[rest.length - 1]] ?? "/store")
  }
  if (first === "kategorie-produktu") {
    return target((rest.length && LEGACY_CATEGORIES[rest[rest.length - 1]]) || "/store")
  }
  if (first === "category") {
    // Stránka kurzů už není (Family of Move) — na úvod.
    return target("")
  }
  if (first.startsWith("dovolena")) {
    return target("")
  }
  if (Object.hasOwn(LEGACY_PAGES, first) && (rest.length === 0 || first === "my-account" || first === "stitek-produktu")) {
    return target(LEGACY_PAGES[first])
  }
  return null
}
