/**
 * Ruční čára: z bodů kresby udělá cestu, která se lehce třese a přetahuje,
 * jako tužka. Náhoda je ze `seed`, takže server i prohlížeč nakreslí totéž.
 */
export type Pt = readonly [number, number]

const STEP = 15

const random = (seed: number) => {
  let a = (seed * 2654435761) >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Křivka body (Catmull-Rom) — hrubé body, hladký oblouk. */
const smooth = (pts: readonly Pt[], closed: boolean): Pt[] => {
  const n = pts.length
  const at = (i: number) => (closed ? pts[(i + n) % n] : pts[Math.min(n - 1, Math.max(0, i))])
  const out: Pt[] = []
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)]
    for (let k = 0; k < 6; k++) {
      const t = k / 6
      const f = (j: 0 | 1) =>
        0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t * t + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t * t * t)
      out.push([f(0), f(1)])
    }
  }
  out.push(closed ? pts[0] : pts[n - 1])
  return out
}

/** Body po zhruba stejných krocích; rohy zůstávají (konec každé úsečky). */
const resample = (pts: readonly Pt[]): Pt[] => {
  const out: Pt[] = [pts[0]]
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]
    const [x1, y1] = pts[i]
    const parts = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / STEP))
    for (let k = 1; k <= parts; k++) out.push([x0 + ((x1 - x0) * k) / parts, y0 + ((y1 - y0) * k) / parts])
  }
  return out
}

export function rough(
  points: readonly Pt[],
  { curve = false, closed = false, seed, jitter }: { curve?: boolean; closed?: boolean; seed: number; jitter: number }
): string {
  const next = random(seed)
  const base = curve ? smooth(points, closed) : closed ? [...points, points[0]] : points
  const pts = resample(base).map(([x, y]) => [x + (next() - 0.5) * 2 * jitter, y + (next() - 0.5) * 2 * jitter] as const)
  const f = (n: number) => String(Math.round(n * 10) / 10)

  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`
  for (let i = 1; i < pts.length - 1; i++) {
    const [x, y] = pts[i]
    d += `Q${f(x)} ${f(y)} ${f((x + pts[i + 1][0]) / 2)} ${f((y + pts[i + 1][1]) / 2)}`
  }
  const end = pts[pts.length - 1]
  return `${d}L${f(end[0])} ${f(end[1])}`
}
