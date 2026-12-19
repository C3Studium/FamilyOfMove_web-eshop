/**
 * Fotky z knihovny médií Studia přes naši doménu (právní brief E1, 29. 11. 2026).
 *
 * Většina fotek jde přes `next/image` (`/_next/image`), takže je prohlížeč tahá
 * od nás. Shadery (`THREE.TextureLoader`) ale dostávaly přímou adresu úložiště
 * Supabase — a prohlížeč návštěvníka tak hned při načtení stránky, bez souhlasu,
 * posílal svou IP adresu Supabase (podle zásad mimo EU). Rewrite v `next.config.mjs`
 * (`/cms-media/*` → veřejný bucket `cms-media`) dělá z úložiště obyčejnou cestu
 * na našem webu; prohlížeč mluví jen s familyofmove.cz.
 */
const PUBLIC_BUCKET = "/storage/v1/object/public/cms-media/"

export const sameOriginMedia = (
  url: string,
  supabaseUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL
): string => {
  const base = (supabaseUrl ?? "").replace(/\/+$/, "")
  if (!base || !url) return url
  const prefix = `${base}${PUBLIC_BUCKET}`
  return url.startsWith(prefix) ? `/cms-media/${url.slice(prefix.length)}` : url
}
