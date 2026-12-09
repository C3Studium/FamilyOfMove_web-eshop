/**
 * Natržený papír — polygony pro `clip-path` (port z prototypu 1:1).
 *
 * Všechno je seedované, tedy deterministické. Počítá se na serveru
 * (`index.tsx`) a klient dostane hotové řetězce, takže se server a prohlížeč
 * nemají jak rozejít v poslední číslici `Math.sin` (hydratace).
 */

/** Lehký seedovaný generátor (Park–Miller). */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1
  return () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

/** Dlaždice rychlého vstupu: zubaté všechny čtyři strany (amplituda v px). */
export function tornRect(seed: number, amp = 4): string {
  if (amp === 0) amp = 1e-9
  const r = rng(seed)
  const edge = (n: number, f: (t: number, a: string) => string) => {
    const out: string[] = []
    for (let k = 0; k <= n; k++) {
      const t = k / n
      const a = Math.max(
        0,
        amp * 0.55 +
          Math.sin(t * 7 + seed) * amp * 0.3 +
          (r() - 0.5) * amp * 0.9 +
          (r() < 0.08 ? r() * amp : 0)
      )
      out.push(f(t, a.toFixed(1)))
    }
    return out
  }
  return (
    "polygon(" +
    [
      ...edge(30, (t, a) => `${(t * 100).toFixed(2)}% ${a}px`),
      ...edge(12, (t, a) => `calc(100% - ${a}px) ${(t * 100).toFixed(2)}%`),
      ...edge(30, (t, a) => `${(100 - t * 100).toFixed(2)}% calc(100% - ${a}px)`),
      ...edge(12, (t, a) => `${a}px ${(100 - t * 100).toFixed(2)}%`),
    ].join(",") +
    ")"
  )
}

/** Arch s fotkou: natržené okraje (`tear`) a světlejší lem za ním (`rim`). */
export function sheetEdges(): { tear: string; rim: string } {
  let s = 11
  const r = () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
  const edge = (n: number, f: (t: number, a: number) => string) => {
    const out: string[] = []
    for (let i = 0; i <= n; i++) {
      const t = i / n
      const a = Math.max(
        0,
        4.5 +
          Math.sin(t * 9 + n) * 2.2 +
          Math.sin(t * 31) * 1.2 +
          (r() - 0.5) * 3.4 +
          (r() < 0.07 ? r() * 5 : 0)
      )
      out.push(f(t, a))
    }
    return out
  }
  const mk = (k: number) => {
    s = 11 + k
    const off = k ? 2.6 : 0
    const A = (a: number) => Math.max(0, a - off).toFixed(1)
    return (
      "polygon(" +
      [
        ...edge(46, (t, a) => `${(t * 100).toFixed(2)}% ${A(a)}px`),
        ...edge(26, (t, a) => `calc(100% - ${A(a)}px) ${(t * 100).toFixed(2)}%`),
        ...edge(46, (t, a) => `${(100 - t * 100).toFixed(2)}% calc(100% - ${A(a)}px)`),
        ...edge(26, (t, a) => `${A(a)}px ${(100 - t * 100).toFixed(2)}%`),
      ].join(",") +
      ")"
    )
  }
  return { tear: mk(0), rim: mk(1) }
}

/** Výplň CTA při najetí: natržená pravá hrana (žlutá vrstva a krémová pod ní). */
export function ctaEdges(): { top: string; rim: string } {
  const mk = (seed: number, extra: number) => {
    const r = rng(seed)
    const p = ["0 0"]
    const N = 9
    for (let i = 0; i <= N; i++) {
      const a = 2 + r() * 9 + (r() < 0.2 ? r() * 5 : 0)
      p.push(`calc(100% - ${(a - extra).toFixed(1)}px) ${((i * 100) / N).toFixed(1)}%`)
    }
    p.push("0 100%")
    return `polygon(${p.join(",")})`
  }
  return { top: mk(5, 0), rim: mk(9, 4) }
}

/** Všechny tvary hero najednou — co `index.tsx` předá klientovi. */
export type HeroShapes = {
  tear: string
  rim: string
  ctaTop: string
  ctaRim: string
  /** Pro každou dlaždici: natržená (aktivní) a rovná (klidová) podoba. */
  tiles: { torn: string; flat: string }[]
}

export function heroShapes(count: number): HeroShapes {
  const { tear, rim } = sheetEdges()
  const { top, rim: ctaRim } = ctaEdges()
  return {
    tear,
    rim,
    ctaTop: top,
    ctaRim,
    tiles: Array.from({ length: count }, (_, i) => ({
      torn: tornRect(11 + i * 17, 5),
      flat: tornRect(11 + i * 17, 0),
    })),
  }
}
