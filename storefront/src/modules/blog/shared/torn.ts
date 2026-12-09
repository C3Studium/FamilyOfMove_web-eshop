/**
 * Natržený papír a okraje tlačítek — polygony pro `clip-path`, port funkcí
 * `tornRect`, `tornNote` a `edgeMk` z prototypu 03-blog-clanek (1:1).
 *
 * Seedované, tedy deterministické. Počítá se na serveru (`Article/index.tsx`)
 * a klient dostane hotové řetězce — `Math.sin` se mezi Node a prohlížečem
 * může lišit v poslední číslici a hydratace by to vzala jako rozdíl.
 */

/** Lehký seedovaný generátor (Park–Miller). */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1
  return () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

/** Natržené hrany obdélníku (amplituda v px); `sides` = které strany. */
export function tornRect(seed: number, amp = 4, sides = "trbl"): string {
  if (amp === 0) amp = 1e-9
  const r = rng(seed)
  const E = (n: number, f: (t: number, a: string) => string, on: boolean) => {
    const o: string[] = []
    for (let k = 0; k <= n; k++) {
      const t = k / n
      const a = on
        ? Math.max(0, amp * 0.55 + Math.sin(t * 7 + seed) * amp * 0.3 + (r() - 0.5) * amp * 0.9 + (r() < 0.08 ? r() * amp : 0))
        : 0
      o.push(f(t, a.toFixed(1)))
    }
    return o
  }
  return (
    "polygon(" +
    [
      ...E(30, (t, a) => `${(t * 100).toFixed(2)}% ${a}px`, sides.includes("t")),
      ...E(12, (t, a) => `calc(100% - ${a}px) ${(t * 100).toFixed(2)}%`, sides.includes("r")),
      ...E(30, (t, a) => `${(100 - t * 100).toFixed(2)}% calc(100% - ${a}px)`, sides.includes("b")),
      ...E(12, (t, a) => `${a}px ${(100 - t * 100).toFixed(2)}%`, sides.includes("l")),
    ].join(",") +
    ")"
  )
}

/** Lístek: zubatý obrys v procentech (amplituda v %, `n` zubů na stranu). */
export function tornNote(seed: number, amp = 3, n = 6): string {
  const r = rng(seed * 997 + 11)
  const p: [number, number][] = []
  const j = () => (r() - 0.5) * 2 * amp
  const e = (v: number) => Math.max(0, Math.min(100, v))
  for (let i = 0; i < n; i++) p.push([(i / n) * 100, Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([100 - Math.abs(j()), (i / n) * 100])
  for (let i = 0; i < n; i++) p.push([100 - (i / n) * 100, 100 - Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([Math.abs(j()), 100 - (i / n) * 100])
  return "polygon(" + p.map(([x, y]) => `${e(x).toFixed(2)}% ${e(y).toFixed(2)}%`).join(",") + ")"
}

/** Roztřepená pravá hrana výplně tlačítka (`.cta::before/::after`). */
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
