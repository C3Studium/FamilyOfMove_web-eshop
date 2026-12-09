/*
 * Natržené okraje (clip-path polygony) — 1:1 z prototypu 04-eshop (`tornRect`,
 * `tornNote`, `edgeMk`). Deterministické (seedovaný Park–Miller), takže server
 * i klient spočítají stejný řetězec a hydratace nehlásí neshodu.
 *
 * Domovská výzva má tytéž funkce v `modules/home/ShopCta/torn.ts`, jen bez
 * volby stran (`sides`), kterou tady potřebuje spodní list filtrů (jen horní hrana).
 */

function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

/** Obdélník s natrženými hranami; `sides` = které hrany (t, r, b, l). */
export function tornRect(seed: number, amp = 4, sides = "trbl"): string {
  if (amp === 0) amp = 1e-9
  const r = rng(seed)
  const edge = (n: number, on: boolean, f: (t: number, a: string) => string) => {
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
      ...edge(30, sides.includes("t"), (t, a) => `${(t * 100).toFixed(2)}% ${a}px`),
      ...edge(12, sides.includes("r"), (t, a) => `calc(100% - ${a}px) ${(t * 100).toFixed(2)}%`),
      ...edge(30, sides.includes("b"), (t, a) => `${(100 - t * 100).toFixed(2)}% calc(100% - ${a}px)`),
      ...edge(12, sides.includes("l"), (t, a) => `${a}px ${(100 - t * 100).toFixed(2)}%`),
    ].join(",") +
    ")"
  )
}

/** Natržený lístek (cenovky, poznámky, štítky). */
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
export function edgeMk(seed: number, extra = 0): string {
  const r = rng(seed)
  const p = ["0 0"]
  for (let i = 0; i <= 9; i++) {
    const a = 2 + r() * 9 + (r() < 0.2 ? r() * 5 : 0)
    p.push(`calc(100% - ${(a - extra).toFixed(1)}px) ${((i * 100) / 9).toFixed(1)}%`)
  }
  p.push("0 100%")
  return `polygon(${p.join(",")})`
}

/* Hrany, které prototyp kladl na :root — tady na kořen stránky. */
export const PAGE_EDGES = {
  "--chipEdge": tornNote(8, 5, 3),
  "--ctaT": edgeMk(5),
  "--ctaR": edgeMk(9, 4),
  "--fsEdge": tornRect(27, 8, "t"),
  "--hlEdge": tornNote(61, 4, 4),
} as const

export const HERO_TEAR = tornRect(41, 9)
export const HERO_RIM = tornRect(41, 6)
