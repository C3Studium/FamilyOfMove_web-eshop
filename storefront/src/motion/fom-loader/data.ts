// Opona Family of Move — data a geometrie (port prototypu `family-of-move-loader`).
//
// Všechno, co se ladí, je tady a jen tady — stejně jako v prototypu:
//
//   PIECES          geometrie značky ve čtvercovém rámu 256 × 256 (díly F, o, M)
//   LINE / add()    trasa míčku, jeden pohyb = jeden záznam; doby násobí TEMPO
//   LETTERS         které díly patří ke kterému písmenu, jejich tahy perem a časy
//   TEMPO           tempo celé trasy
//   DOCK_E, DOCK_D  křivka a doba letu loga do hlavičky
//   T_SPLIT         kdy let začíná (krátce po dopadu do „o")
//   LOCKUP          kde v logu hlavičky (fom-lockup.svg) sedí rám značky
//
// Čisté funkce a čísla, žádný DOM — kreslí `scene.ts`, časuje `Preloader.tsx`.

export type Pt = [number, number]

/* ── Křivky a pomocníci ── */

export const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x))
export const seg = (t: number, a: number, b: number) => clamp((t - a) / (b - a))
export const lerp = (a: number, b: number, k: number) => a + (b - a) * k
export const back = (x: number) => {
  const c1 = 1.70158
  const c3 = c1 + 1
  return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2
}
export const io = (x: number) => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2)
export const eIn = (x: number) => x ** 3
export const eOut = (x: number) => 1 - (1 - x) ** 3
export const bump = (x: number) => Math.sin(Math.PI * clamp(x))
/** Tlumená pružina po nárazu: 0 před ním, pak doznívá. */
export const spring = (x: number) => (x < 0 ? 0 : Math.exp(-x * 7) * Math.cos(x * 24))

/** CSS `cubic-bezier(x1, y1, x2, y2)`: x → t (Newton, pak půlení), vrací y. */
export const bez = (x1: number, y1: number, x2: number, y2: number) => {
  const cx = 3 * x1
  const bx = 3 * (x2 - x1) - cx
  const ax = 1 - cx - bx
  const cy = 3 * y1
  const by = 3 * (y2 - y1) - cy
  const ay = 1 - cy - by
  const X = (t: number) => ((ax * t + bx) * t + cx) * t
  const Y = (t: number) => ((ay * t + by) * t + cy) * t
  const dX = (t: number) => (3 * ax * t + 2 * bx) * t + cx
  return (x: number) => {
    if (x <= 0) return 0
    if (x >= 1) return 1
    let t = x
    for (let i = 0; i < 8; i++) {
      const e = X(t) - x
      const d = dX(t)
      if (Math.abs(e) < 1e-6) return Y(t)
      if (Math.abs(d) < 1e-6) break
      t -= e / d
    }
    let lo = 0
    let hi = 1
    t = x
    for (let i = 0; i < 30; i++) {
      const v = X(t)
      if (Math.abs(v - x) < 1e-6) break
      if (v < x) lo = t
      else hi = t
      t = (lo + hi) / 2
    }
    return Y(t)
  }
}

/** Lomená čára jako `d` cesty SVG. */
export const D = (pts: Pt[], close = false) =>
  "M" + pts.map((p) => p[0].toFixed(2) + "," + p[1].toFixed(2)).join(" L") + (close ? " Z" : "")

/* ── Dok: let loga do hlavičky ── */

/** Malé zhoupnutí zpátky, pak rychlý tah do místa v hlavičce. */
export const DOCK_E = bez(0.62, -0.22, 0.16, 1)
/** Prolnutí podkladu opony. */
export const FADE_E = bez(0.4, 0, 0.2, 1)

/* ── Značka ── */

/** Rám 256 × 256; (a, b) jsou souřadnice v kosočtverci značky (0–1). */
const mkP = (r: number, cx = 128, cy = 128) => (a: number, b: number): Pt => [
  cx - r + a * r + b * r,
  cy + a * r - b * r,
]
export const LP = mkP(94)

/** Díly značky (body v souřadnicích kosočtverce). Pořadí = indexy v LETTERS. */
export const PIECES: Pt[][] = [
  [[0.0, 0.48], [0, 1], [0.24, 0.76]], // 0 M levá noha
  [[0.12, 0.0], [0.0, 0.0], [0.0, 0.12]], // 1 roh
  [[0.0, 0.12], [0.0, 0.48]], // 2 F nahoře
  [[0.3333, 0], [0.3333, 0.3]], // 3 F prostřední čárka
  [[0.12, 0.0], [1.0, 0.0]], // 4 F dřík
  [[0.72, 0.72], [1, 1], [1.0, 0.68]], // 5 šipka (M pravá noha)
  [[0.24, 0.76], [0.5, 0.5], [0.72, 0.72]], // 6 sloup (M stojka)
  [[0.6667, 0.0], [0.6667, 0.3333], [0.8233, 0.3333]], // 7 střecha o, vlevo
  [[1.0, 0.0], [1.0, 0.42]], // 8 o vpravo
  [[1.0, 0.42], [1.0, 0.68]], // 9 ocásek o
  [[0.8233, 0.3333], [1.0, 0.3333]], // 10 střecha o, vpravo
]
/** Šířka tahu značky v jednotkách rámu. */
export const MARK_W = 16

/** Kde v `public/fom/logo/fom-lockup.svg` (viewBox 516 × 228) sedí rám 256 značky. */
export const LOCKUP = { w: 516, h: 228, x: -14, y: -14 } as const

/* ── Trasa míčku (parkour přes značku) ── */

export const BR = 8 // poloměr míčku
export const HOLE = LP(5 / 6, 1 / 6) // dopad: střed „o"
const TOP_M = 128 - 8 - BR // horní hrana vodorovného tahu M
const NUL = Math.SQRT1_2
const LAUNCH_B = 0.27 // kde na levé horní hraně míček poprvé dopadne
/** Vnější povrch levé horní hrany (L → T). */
const SL = (k: number): Pt => {
  const L = LP(0, 0)
  const T = LP(0, 1)
  const o = (8 + BR) / Math.SQRT2
  return [lerp(L[0], T[0], k) - o, lerp(L[1], T[1], k) - o]
}
/** Výška boule, která míček vystřelí (záporná = poddá se pod ním). */
export const hB = (u: number) =>
  u < 0.35 ? -6 * Math.sin(((u / 0.35) * Math.PI) / 2) : lerp(-6, 24, ((u - 0.35) / 0.65) ** 1.5)
const par = (p0: Pt, p1: Pt, h: number, u: number): Pt => [
  lerp(p0[0], p1[0], u),
  lerp(p0[1], p1[1], u) - h * 4 * u * (1 - u),
]

export const TEMPO = 0.64
/** Zábradlí vyrůstá z vodorovného tahu M. */
export const RAIL = { x0: 150, x1: 188, y: 97, posts: [156, 182] as const }
export const RAIL_P: Pt = [169, RAIL.y - 1.5 - BR]
export const WALL_P: Pt = [128 + 8 + BR, 56] // míček na pravé straně horní části M
/** Hladina sloupce (M stojka), která míček nese. */
export const RIDE_Y1 = LP(2 / 3, 1 / 3)[1] - 7
const RIDE_Y0 = LP(0.29, 0.71)[1] - 12
export const EDGE_P: Pt = [206, TOP_M] // hrana šipky: odraz do precision skoku
const O_TOP: Pt = [128, LP(2 / 3, 1 / 3)[1] - 8 - BR] // na horním rohu „o"
/** Rozjezd od prvního snímku, zrychluje až nahoru. */
export const RIDE_E = (u: number) => 0.45 * u + 0.55 * u * u
const oDip = (u: number) => 4.5 * Math.sin(Math.PI * u)

export type LineSeg = {
  name: string
  t0: number
  dur: number
  f: (u: number) => Pt
  /** na povrchu (dotyk) */
  ground?: boolean
  /** rychlý let: duchové za míčkem */
  fast?: boolean
  /** let s tečkovanou stopou (precision) */
  air?: boolean
  land?: number
  /** stojí v „o" */
  stick?: boolean
}

export const LINE: LineSeg[] = []
export const S: Record<string, LineSeg> = {}
export const LAUNCH_AT = SL(LAUNCH_B)

{
  let t = 0.45
  const add = (name: string, dur: number, f: (u: number) => Pt, extra: Partial<LineSeg> = {}) => {
    const sg: LineSeg = { name, t0: t, dur: dur * TEMPO, f, ...extra }
    LINE.push(sg)
    S[name] = sg
    t += dur * TEMPO
  }
  const P1 = LAUNCH_AT
  const out = (h: number): Pt => [P1[0] - NUL * h, P1[1] - NUL * h]
  add("drop", 0.5, (u) => [lerp(P1[0] - 70, P1[0], u), lerp(-80, P1[1], u * u)])
  add("launch", 0.28, (u) => out(hB(u)), { ground: true }) // F ho odhodí
  add("fly", 0.66, (u) => par(out(24), O_TOP, 62, u), { fast: true })
  add("obounce", 0.13, (u) => [O_TOP[0], O_TOP[1] + oDip(u)], { ground: true }) // „o" se poddá a vyhodí
  add("ride", 0.46, (u) => [128, lerp(RIDE_Y1, RIDE_Y0, RIDE_E(u)) - BR - 1], { ground: true }) // sloupec ho nese
  add("climb", 0.5, (u) => par([128, RIDE_Y0 - BR - 1], RAIL_P, 36, u), { fast: true }) // ze sloupce na zábradlí
  add("rail", 0.1, (u) => [RAIL_P[0], RAIL_P[1] + 3 * Math.sin(Math.PI * u)], { ground: true }) // ťuk
  add("toWall", 0.3, (u) => par(RAIL_P, WALL_P, 12, u)) // nahoru k horní části M
  add("kick", 0.08, (u) => [WALL_P[0] - 2.4 * Math.sin(Math.PI * u), WALL_P[1]], { ground: true }) // odraz nohama
  add("toEdge", 0.52, (u) => par(WALL_P, EDGE_P, 30, u), { fast: true }) // přes zábradlí na hranu
  add("bal", 0.15, (u) => [EDGE_P[0], EDGE_P[1] + 2.6 * Math.sin(Math.PI * u)], { ground: true }) // doskok a hned dál
  add("prec", 0.66, (u) => par(EDGE_P, HOLE, 64, u), { air: true, land: 0.5 }) // precision skok
  add("stick", 0.2, (u) => [HOLE[0], HOLE[1] + 2.5 * Math.sin(Math.PI * u)], { ground: true }) // dopad do „o"
  add("rest", 0.55, () => HOLE, { stick: true }) // zůstane a naplní se
}

// Jeden souvislý pohyb: každý dotyk je hladká křivka (kubický Hermite mezi
// dvěma lety), která přenese rychlost dovnitř do rychlosti ven a jen trochu
// se zaboří do povrchu, místo aby na něm zastavila.
{
  const vel = (sg: LineSeg, u: number): Pt => {
    const e = 0.002
    const a = sg.f(clamp(u - e))
    const b = sg.f(clamp(u + e))
    const du = clamp(u + e) - clamp(u - e)
    return [(b[0] - a[0]) / (du * sg.dur), (b[1] - a[1]) / (du * sg.dur)]
  }
  const CONTACTS: Record<string, Pt> = { obounce: [0, -1], rail: [0, -1], kick: [1, 0], bal: [0, -1] }
  for (const name in CONTACTS) {
    const sg = S[name]
    const i = LINE.indexOf(sg)
    const prev = LINE[i - 1]
    const next = LINE[i + 1]
    const n = CONTACTS[name]
    const p0 = prev.f(1)
    const p1 = next.f(0)
    const v0 = vel(prev, 1)
    const v1 = vel(next, 0)
    const T = sg.dur
    const pc = sg.f(0.5)
    sg.f = (u) => {
      const h00 = 2 * u ** 3 - 3 * u * u + 1
      const h10 = u ** 3 - 2 * u * u + u
      const h01 = -2 * u ** 3 + 3 * u * u
      const h11 = u ** 3 - u * u
      let x = h00 * p0[0] + h10 * T * v0[0] + h01 * p1[0] + h11 * T * v1[0]
      let y = h00 * p0[1] + h10 * T * v0[1] + h01 * p1[1] + h11 * T * v1[1]
      // nikdy víc než pár px do povrchu: zbytek ukáže zmáčknutí
      const d = (x - pc[0]) * n[0] + (y - pc[1]) * n[1]
      const lim = -3.2
      if (d < lim) {
        const k = lim - d
        x += n[0] * k * 0.85
        y += n[1] * k * 0.85
      }
      return [x, y]
    }
  }
}

export const T_LAND = LINE[LINE.length - 1].t0

export function posAt(t: number): Pt {
  if (t < LINE[0].t0) return LINE[0].f(0)
  for (const sg of LINE) if (t < sg.t0 + sg.dur) return sg.f(clamp((t - sg.t0) / sg.dur))
  return HOLE
}

export function segAt(t: number): LineSeg {
  for (const sg of LINE) if (t < sg.t0 + sg.dur) return sg
  return LINE[LINE.length - 1]
}

/** Nárazy: čas, síla, úhel normály (°) — každý jedna tlumená pružina. */
export const IMPACTS = [
  { t: S.launch.t0, a: 0.62, n: 45 },
  { t: S.obounce.t0, a: 0.6, n: 90 },
  { t: S.rail.t0, a: 0.58, n: 90 },
  { t: S.kick.t0, a: 0.52, n: 180 },
  { t: S.bal.t0, a: 0.5, n: 90 },
  { t: S.stick.t0, a: 0.62, n: 90 },
  { t: S.rest.t0, a: 0.55, n: 90 },
]

/** Precision skok — z hrany šipky do „o". Zůstává jako žlutá čára v logu. */
export const PREC = S.prec
export const PREC_PTS: Pt[] = Array.from({ length: 61 }, (_, i) => PREC.f(i / 60))

/* ── Písmena: F, o, M (stojka, levá noha, pravá noha) ── */

/** Rychlost pera (jednotek rámu za s) a jeho křivka. */
const PEN_SPD = 300
const PEN_E = bez(0.25, 0.35, 0.5, 1)
/** Šířka masky pera: přesně šířka tahu, aby nikdy neukázala začátek odbočky dřív. */
export const PEN_MASK_W = 17

type LetterSource = {
  name: string
  /** indexy PIECES */
  p: number[]
  t0: number
  /** do kdy psaní skončí (jinak délka / PEN_SPD) */
  until?: () => number
  d?: number
  /** navazuje na konec jiného písmena (F → o jedním tempem) */
  from?: string
  e?: (x: number) => number
  /** hladina sloupce (M stojka) */
  ease?: (x: number) => number
  /** tahy perem v souřadnicích kosočtverce */
  strokes?: Pt[][]
}

const CHAIN: { F1: number } = { F1: 0 }

const LETTER_SOURCE: LetterSource[] = [
  {
    name: "F",
    p: [1, 2, 3, 4],
    t0: 0.12,
    until: () => CHAIN.F1,
    e: bez(0.4, 0, 1, 1),
    strokes: [
      [[1, 0], [0, 0], [0, 0.42]], // zdola po čáře F do levého rohu a rovnou do horní čárky
      [[1 / 3, 0], [1 / 3, 0.3]], // prostřední čárka
    ],
  },
  {
    name: "o",
    p: [7, 8, 9, 10],
    t0: 0,
    from: "F",
    until: () => S.ride.t0,
    e: (x) => x,
    strokes: [
      [[2 / 3, 1 / 3], [2 / 3, 0], [1, 0], [1, 1 / 3], [2 / 3, 1 / 3]], // jedna smyčka shora
      [[1, 1 / 3], [1, 0.68]], // a ven po rámu
    ],
  },
  // M stojka: tekutý sloupec, který míček zvedne
  { name: "M1", p: [6], t0: S.ride.t0, d: S.ride.dur, ease: RIDE_E },
  {
    name: "M3",
    p: [0],
    t0: S.ride.t0 + S.ride.dur,
    until: () => S.kick.t0 - 0.02,
    e: (x) => x,
    strokes: [[[0, 0.52], [0, 1], [0.2, 0.8]]], // levá noha nahoru, přes vrchol, dolů k údolí
  },
  {
    name: "M2",
    p: [5],
    t0: S.kick.t0 - 0.02,
    until: () => S.bal.t0 - 0.02,
    e: bez(0, 0, 0.45, 1),
    strokes: [[[0.8, 0.8], [1, 1], [1, 0.66]]], // nahoru na pravý vrchol a dolů po pravé noze
  },
]

export type PenSeg = { a: Pt; b: Pt; L: number; cum: number }

export type Letter = {
  name: string
  p: number[]
  t0: number
  d: number
  /** písmo perem: celkový tah a jeho úseky (rovné, za sebou) */
  e: (x: number) => number
  segs: PenSeg[] | null
  Ltot: number
  /** tekutý sloupec: hladina a rámeček */
  ease: (x: number) => number
  x0: number
  x1: number
  y0: number
  y1: number
}

const strokeLen = (strokes: Pt[][]) =>
  strokes.reduce((acc, pts) => {
    let l = 0
    for (let k = 1; k < pts.length; k++) {
      const A = LP(...pts[k - 1])
      const B = LP(...pts[k])
      l += Math.hypot(B[0] - A[0], B[1] - A[1])
    }
    return acc + l
  }, 0)

export const LETTERS: Letter[] = LETTER_SOURCE.map((src) => {
  const pts = src.p.flatMap((i) => PIECES[i].map((q) => LP(...q)))
  const xs = pts.map((q) => q[0])
  const ys = pts.map((q) => q[1])
  let segs: PenSeg[] | null = null
  let Ltot = 0
  if (src.strokes) {
    segs = []
    for (const stroke of src.strokes) {
      for (let k = 1; k < stroke.length; k++) {
        const a = LP(...stroke[k - 1])
        const b = LP(...stroke[k])
        const L = Math.hypot(b[0] - a[0], b[1] - a[1])
        segs.push({ a, b, L, cum: Ltot })
        Ltot += L
      }
    }
    // F a o jedou jedním tempem a předají si pero bez pauzy
    if (src.name === "F") {
      const o = LETTER_SOURCE.find((q) => q.name === "o")
      const oL = o?.strokes ? strokeLen(o.strokes) : 0
      CHAIN.F1 = src.t0 + ((S.ride.t0 - src.t0) * Ltot) / (Ltot + oL)
    }
  }
  const t0 = src.from ? CHAIN.F1 : src.t0
  const d = src.until ? src.until() - t0 : src.d ?? Ltot / PEN_SPD
  return {
    name: src.name,
    p: src.p,
    t0,
    d,
    e: src.e ?? PEN_E,
    segs,
    Ltot,
    ease: src.ease ?? io,
    x0: Math.min(...xs) - 14,
    x1: Math.max(...xs) + 14,
    y0: Math.min(...ys) - 12,
    // hladina sloupce je celou cestu přímo pod míčkem
    y1: src.name === "M1" ? RIDE_Y1 : Math.max(...ys) + 12,
  }
})

/* ── Reakce značky, zábradlí, stěna, dopad ── */

/** Rozvlnění podél rovného dílu: z a do b, vytlačené po normále n profilem prof(u). */
export function swell(a: Pt, b: Pt, n: Pt, prof: (u: number) => number) {
  const pts: Pt[] = []
  for (let i = 0; i <= 40; i++) {
    const u = i / 40
    const h = prof(u)
    pts.push([lerp(a[0], b[0], u) + n[0] * (7.5 + h), lerp(a[1], b[1], u) + n[1] * (7.5 + h)])
  }
  return D(pts) + ` L${b[0]},${b[1]} L${a[0]},${a[1]} Z`
}

export const LAUNCH_SWELL = { a: LP(0, LAUNCH_B - 0.1), b: LP(0, LAUNCH_B + 0.1), n: [-NUL, -NUL] as Pt }

/* ── Časová osa (s) ── */

export const DOCK_D = 0.7
/** Let do hlavičky začíná krátce po dopadu. */
export const T_SPLIT = T_LAND + 0.38
export const T_DONE = T_SPLIT + DOCK_D + 0.05
/** Prolnutí podkladu: od, do (s po T_SPLIT). */
export const FADE_FROM = 0.1
export const FADE_TO = 0.55

/* ── Logo v hlavičce: míček skočí po čáře zpátky na hranu a znovu dopadne ── */

export const HOVER = { crouch: 0.1, dur: 0.5, land: 0.16 } as const
