/**
 * Protokoly o zdravotní nezávadnosti glazur (LEGAL_AUDIT.md § 0b, N1).
 *
 * Výrobky, u které tvrdíme „zdravotně nezávadné glazury“ nebo ji nabízíme
 * na jídlo a pití, podléhá nařízení (ES) č. 1935/2004 a vyhlášce č. 38/2001 Sb.
 * (limity uvolňování olova a kadmia). Tvrzení smí v popisu stát jen u glazury,
 * ke které je tady protokol. Stránka `/certifikaty` je vypisuje; FAQ a popisy
 * produktů na ni odkazují.
 *
 * Od 2. 11. 2026 se protokoly nahrávají ve Studiu (typ `certifikat`,
 * „Certifikáty a protokoly", `lib/data/certificates.ts`) — nový protokol
 * nepotřebuje nasazení. Seznamy tady jsou jen záloha pro výpadek CMS;
 * bez protokolu glazuru NEPŘIDÁVAT.
 *
 * Zatím prázdné: protokoly má majitelka u sebe. Dokud nejsou nahrané, stránka
 * říká, že se seznam doplňuje, a skript `backend/src/scripts/food-claims.ts`
 * umí tvrzení z popisů odstranit / vrátit.
 */

export type GlazeCertificate = {
  /** Název glazury tak, jak ho používá majitelka v popisech („transparentní lesklá“). */
  glaze: string
  /** Kdo zkoušel (laboratoř) — z protokolu. */
  laboratory: string
  /** Datum protokolu (ISO `YYYY-MM-DD`). */
  issuedAt: string
  /** Číslo protokolu, je-li na něm. */
  number?: string
  /** Veřejná URL PDF (https). */
  url: string
  /** Co protokol pokrývá (např. „olovo a kadmium, 4% kyselina octová, 24 h“). */
  scope?: string
}

export const GLAZE_CERTIFICATES: readonly GlazeCertificate[] = []

/**
 * Prohlášení o shodě k výrobkům cizích výrobců (elektro apod.).
 */
export type ConformityDeclaration = {
  /** Výrobek tak, jak se jmenuje v obchodě. */
  product: string
  /** Odkaz na produkt (cesta bez země). */
  productPath: string
  /** Výrobce / dovozce z prohlášení. */
  manufacturer: string
  /** Předpisy, se kterými je výrobek ve shodě. */
  scope: string
  /** Datum vystavení (ISO). */
  issuedAt: string
  /** Veřejná URL PDF (https) — doplní se po nahrání do R2. */
  url: string | null
}

export const CONFORMITY_DECLARATIONS: readonly ConformityDeclaration[] = []

