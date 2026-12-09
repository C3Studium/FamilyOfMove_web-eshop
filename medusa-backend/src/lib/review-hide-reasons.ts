/**
 * Důvody k výběru, když majitelka recenzi nepovolí nebo skryje (DSA čl. 17,
 * právní brief G3). Bez importů — čte to administrace (Vite) i server, stejně
 * jako `shop-texty.ts`. Majitelka může napsat i vlastní důvod.
 */
export const REVIEW_HIDE_REASONS = [
  "Recenze obsahuje vulgarity nebo urážky.",
  "Recenze nesouvisí s výrobkem ani s nákupem.",
  "Recenze je reklama nebo spam.",
  "Recenze obsahuje osobní údaje jiné osoby.",
] as const
