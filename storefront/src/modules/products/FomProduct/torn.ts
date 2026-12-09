/*
 * Natržené okraje (clip-path polygony) — 1:1 z prototypu 05-produkt
 * (`tornRect`, `tornNote`, `edgeMk`).
 *
 * Deterministické (seedovaný Park–Miller generátor), takže server i klient
 * spočítají stejný řetězec a hydratace nehlásí neshodu.
 */

function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

/** Obdélník s natrženými hranami (list fotky `--tear`, okraj `--rim`, lightbox). */
export function tornRect(seed: number, amp = 4, sides = "trbl"): string {
  if (amp === 0) amp = 1e-9
  const r = rng(seed)
  const edge = (n: number, f: (t: number, a: string) => string, on: boolean) => {
    const out: string[] = []
    for (let k = 0; k <= n; k++) {
      const t = k / n
      const a = on
        ? Math.max(
            0,
            amp * 0.55 +
              Math.sin(t * 7 + seed) * amp * 0.3 +
              (r() - 0.5) * amp * 0.9 +
              (r() < 0.08 ? r() * amp : 0)
          )
        : 0
      out.push(f(t, a.toFixed(1)))
    }
    return out
  }
  return (
    "polygon(" +
    [
      ...edge(30, (t, a) => `${(t * 100).toFixed(2)}% ${a}px`, sides.includes("t")),
      ...edge(12, (t, a) => `calc(100% - ${a}px) ${(t * 100).toFixed(2)}%`, sides.includes("r")),
      ...edge(30, (t, a) => `${(100 - t * 100).toFixed(2)}% calc(100% - ${a}px)`, sides.includes("b")),
      ...edge(12, (t, a) => `${a}px ${(100 - t * 100).toFixed(2)}%`, sides.includes("l")),
    ].join(",") +
    ")"
  )
}

/** Natržený lístek (cenovka, poznámky, náhledy, tlačítka). */
export function tornNote(seed: number, amp = 3, n = 6): string {
  const r = rng(seed * 997 + 11)
  const p: [number, number][] = []
  const j = () => (r() - 0.5) * 2 * amp
  const e = (v: number) => Math.max(0, Math.min(100, v))
  for (let i = 0; i < n; i++) p.push([(i / n) * 100, Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([100 - Math.abs(j()), (i / n) * 100])
  for (let i = 0; i < n; i++) p.push([100 - (i / n) * 100, 100 - Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([Math.abs(j()), 100 - (i / n) * 100])
  return "polygon(" + p.map(([x, y]) => e(x).toFixed(2) + "% " + e(y).toFixed(2) + "%").join(",") + ")"
}

/** Roztřepená pravá hrana výplně tlačítka (`--ctaT` žlutá, `--ctaR` papírová pod ní). */
export function ctaEdge(seed: number, extra = 0): string {
  const r = rng(seed)
  const p = ["0 0"]
  for (let i = 0; i <= 9; i++) {
    const a = 2 + r() * 9 + (r() < 0.2 ? r() * 5 : 0)
    p.push(`calc(100% - ${(a - extra).toFixed(1)}px) ${((i * 100) / 9).toFixed(1)}%`)
  }
  p.push("0 100%")
  return `polygon(${p.join(",")})`
}

/* Tvary sdílené celou stránkou — jako `root.setProperty(…)` v prototypu. */
export const EDGES = {
  "--ctaT": ctaEdge(5),
  "--ctaR": ctaEdge(9, 4),
  "--cbEdge": tornNote(5, 4, 4),
  "--chipEdge": tornNote(8, 5, 3),
  "--hlEdge": tornNote(61, 4, 4),
  "--tc": tornNote(91, 3, 4),
  "--lbEdge": tornRect(97, 6),
} as const

/** List a okraj n-té fotky galerie (prototyp: `tornRect(51 + i * 7, 8 | 5)`). */
export const figureEdges = (index: number) => ({
  "--tear": tornRect(51 + index * 7, 8),
  "--rim": tornRect(51 + index * 7, 5),
})
