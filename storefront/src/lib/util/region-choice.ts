/**
 * Země v adrese obchodu a zapamatovaná volba z přepínače v liště
 * (právní brief A4, 29. 11. 2026).
 *
 * Nařízení o geoblokování (EU) 2018/302 čl. 3 zakazuje poslat zákazníka na
 * jinou verzi obchodu podle toho, odkud přichází. Zapamatovaná je proto jen
 * země, kterou si zákazník SÁM vybral v přepínači — nic z IP adresy ani
 * z jazyka prohlížeče. Kdo si nevybral, dostane výchozí (český) obchod.
 *
 * Bez importů — používá to middleware (Edge) i `node --test`.
 */
export const REGION_CHOICE_COOKIE = "shop_region"

/** Půl roku — totéž říká soupis cookies (`lib/legal/cookies-inventory`). */
export const REGION_CHOICE_MAX_AGE = 60 * 60 * 24 * 180

export type CountryDecision = {
  /** Země, ve které se stránka zobrazí; `undefined` = obchod nemá žádný region. */
  country: string | undefined
  /** Cesta za zemí (`""` = úvod) — kam přesměrovat, když země v adrese není. */
  rest: string
  /** Je země už správně v adrese? */
  inUrl: boolean
}

export const decideCountry = (input: {
  pathname: string
  /** Země zapnutých regionů (malá písmena). */
  enabled: ReadonlySet<string>
  /** Hodnota cookie — může být cokoli. */
  chosen?: string | null
  fallback: string
}): CountryDecision => {
  const { pathname, enabled, fallback } = input
  const first = pathname.split("/")[1]?.toLowerCase() ?? ""

  if (first && enabled.has(first)) {
    return { country: first, rest: "", inUrl: true }
  }

  const chosen = String(input.chosen ?? "").trim().toLowerCase()
  const country = enabled.has(chosen)
    ? chosen
    : enabled.has(fallback)
      ? fallback
      : enabled.values().next().value

  /*
   * Adresa vypnutého regionu (`/sk/…`) — odkaz z e-mailu nebo z hledání. Země se
   * vymění, jinak by vzniklo `/cz/sk/…` a 404. Dvoupísmenná stránka v obchodě
   * není, takže se nic jiného nechytí.
   */
  const deadCountry = /^[a-z]{2}$/.test(first)
  const path = deadCountry ? pathname.slice(first.length + 1) : pathname

  return { country, rest: path === "/" ? "" : path, inUrl: false }
}
