/**
 * Velikosti balíku České pošty — pro admin i server. Bez importů, aby je směl
 * číst prohlížeč (test browser-safe-imports).
 *
 * Hranice platí pro NEJDELŠÍ stranu; jsou z kalkulačky České pošty
 * (`docs/cp-kalkulacka/ukazky/sizes.json`: „do 35 cm (velikost S)", 50, 100,
 * „do 200/240 cm (velikost XL)") — větší balík pošta nevezme.
 */
export type VelikostBaliku = "S" | "M" | "L" | "XL"

export const VELIKOSTI_BALIKU: { value: VelikostBaliku; max: number }[] = [
  { value: "S", max: 35 },
  { value: "M", max: 50 },
  { value: "L", max: 100 },
  { value: "XL", max: 240 },
]

/** „12,5" i „12.5" → 12.5; prázdné nebo nečíselné → `null`. */
export const cisloZPole = (value: unknown): number | null => {
  if (value === null || value === undefined) return null
  const text = String(value).replace(/\s/g, "").replace(",", ".")
  if (!text) return null
  const n = Number(text)
  return Number.isFinite(n) && n > 0 ? n : null
}
