/**
 * Služby — výchozí obsah a geometrie koláže (prototyp `01-hlavni-stranka`,
 * blok `sluzby`, varianta A „Koláž").
 *
 * Geometrie je čistá funkce semínka: server i klient spočítají tytéž
 * polygony, takže se ořezy dají poslat rovnou v HTML a hydratace sedí.
 */

export type ServiceTone = "cream" | "yellow" | "black"

/** Jedna služba, jak ji kreslí koláž i seznam na telefonu. */
export type Service = {
  key: string
  title: string
  text: string
  href: string
  photo: string
  /** Index položky v bloku `index.sluzby`, nebo null (výchozí obsah z kódu). */
  item: number | null
}

/** Výchozí obsah — prototyp slovo od slova. Odkazy na plánované routy webu. */
export const FALLBACK_SERVICES: Omit<Service, "item">[] = [
  {
    key: "parkour",
    title: "Parkour\ntréninky",
    text: "Pravidelné tréninky pro děti, mládež i dospělé.",
    href: "#aktivity",
    photo: "/fom/home/sluzby/parkour.jpg",
  },
  {
    key: "tabory",
    title: "Tábory",
    text: "Letní a příměstské tábory plné pohybu, zážitků a komunity.",
    href: "#aktivity",
    photo: "/fom/home/sluzby/tabory.jpg",
  },
  {
    key: "workshopy",
    title: "Workshopy\n& akce",
    text: "Tematické workshopy, intenzivní kempy a speciální události.",
    href: "/podpora",
    photo: "/fom/home/sluzby/workshop.jpg",
  },
  {
    key: "komunita",
    title: "Komunita",
    text: "Lidé, projekty a prostředí, ve kterém se společně posouváme.",
    href: "/podpora",
    photo: "/fom/home/sluzby/komunita.jpg",
  },
]

export const FALLBACK_TITLE = "Služby"
export const FALLBACK_FOOT = ["Pohyb,", "komunita", "a rozvoj", "v praxi."]

/* ------------------------------------------------------------ geometrie -- */

type Pt = [number, number]

/** Deterministický generátor (Park–Miller), stejný jako v prototypu. */
function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

/** Šikmá dělicí čára mezi řadami (procenta plochy). */
const yMid = (x: number) => 60 - 0.14 * x

/** Hranice segmentů v obou řadách: horní a dolní x hranic 1–3. */
const REST: Record<0 | 1, { t: number[]; b: number[] }> = {
  0: { t: [33, 52, 77], b: [27, 50, 74] },
  1: { t: [29, 52, 75], b: [26, 49, 73] },
}

function seg(row: 0 | 1, i: number): Pt[] {
  const B = REST[row]
  const tl = i ? B.t[i - 1] : 0
  const tr = i < 3 ? B.t[i] : 100
  const bl = i ? B.b[i - 1] : 0
  const br = i < 3 ? B.b[i] : 100
  if (row === 0) {
    return [
      [tl, 0],
      [tr, 0],
      [br, yMid(br)],
      [bl, yMid(bl)],
    ]
  }
  return [
    [tl, yMid(tl) + 0.7],
    [tr, yMid(tr) + 0.7],
    [br, 100],
    [bl, 100],
  ]
}

/** Natržené hrany: každou hranu rozdělí a body posune kolmo (deterministicky). */
function rough(P: Pt[], seed: number, amp = 0.32, n = 9): Pt[] {
  const r = rng(seed)
  const out: Pt[] = []
  for (let e = 0; e < 4; e++) {
    const [x1, y1] = P[e]
    const [x2, y2] = P[(e + 1) % 4]
    const L = Math.hypot(x2 - x1, y2 - y1) || 1
    const nx = -(y2 - y1) / L
    const ny = (x2 - x1) / L
    for (let k = 0; k < n; k++) {
      const t = k / n
      const j =
        k === 0
          ? 0
          : (r() - 0.5) * amp * 2 + (r() < 0.12 ? (r() - 0.5) * amp * 3 : 0)
      out.push([x1 + (x2 - x1) * t + nx * j, y1 + (y2 - y1) * t + ny * j])
    }
  }
  return out
}

const polygon = (P: Pt[]) =>
  `polygon(${P.map(([x, y]) => `${x.toFixed(2)}% ${y.toFixed(2)}%`).join(",")})`

const bbox = (P: Pt[]) => {
  const xs = P.map((p) => p[0])
  const ys = P.map((p) => p[1])
  return {
    l: Math.min(...xs),
    t: Math.min(...ys),
    r: Math.max(...xs),
    b: Math.max(...ys),
  }
}

const pct = (n: number) => `${+n.toFixed(3)}%`

export type Panel = {
  kind: "p" | "t"
  /** clip-path polygon (procenta celé plochy). */
  clip: string
  /** Rámeček fotky = obal polygonu. */
  box: { left: string; top: string; width: string; height: string }
  /** Začátek přechodu do tmy u černé fotky. */
  fade: string
}

export type Slot = {
  tone: ServiceTone
  warm: boolean
  row: 0 | 1
  panels: Panel[]
  /** Umístění textu (CSS proměnné). */
  text: { left: string; top: string; width: string }
}

/** Čtyři pevná místa koláže, varianta A. */
const SLOT_DEF: { tone: ServiceTone; row: 0 | 1; order: ("p" | "t")[]; warm?: boolean }[] = [
  { tone: "cream", row: 0, order: ["p", "t"] },
  { tone: "yellow", row: 0, order: ["t", "p"], warm: true },
  { tone: "cream", row: 1, order: ["t", "p"] },
  { tone: "black", row: 1, order: ["t", "p"] },
]

export const SLOTS: Slot[] = SLOT_DEF.map((def, si) => {
  const segBase = si % 2 === 0 ? 0 : 2
  let text = { left: "0%", top: "0%", width: "10%" }
  const panels = def.order.map((kind, j): Panel => {
    const P = seg(def.row, segBase + j)
    const bb = bbox(P)
    if (kind === "t") {
      const xl = Math.max(P[0][0], P[3][0])
      const xr = Math.min(P[1][0], P[2][0])
      const yt = Math.max(P[0][1], P[1][1])
      const yb = Math.min(P[2][1], P[3][1])
      text = {
        left: pct(xl + 2.6),
        width: pct(Math.max(10, xr - xl - 4.5)),
        top: pct(yt + (yb - yt) * (def.row ? 0.16 : 0.2)),
      }
    }
    return {
      kind,
      clip: polygon(rough(P, 31 + si * 17 + j * 5)),
      box: {
        left: pct(bb.l),
        top: pct(bb.t),
        width: pct(bb.r - bb.l),
        height: pct(bb.b - bb.t),
      },
      fade: pct(bb.l + (bb.r - bb.l) * 0.02),
    }
  })
  return { tone: def.tone, warm: Boolean(def.warm), row: def.row, panels, text }
})

/* ------------------------------------------------- telefon: natržené karty -- */

/** Natržený obdélník karty seznamu (px od hran). */
export function tornRect(seed: number, amp: number): string {
  const r = rng(seed)
  const E = (n: number, f: (t: number, a: string) => string) => {
    const o: string[] = []
    for (let k = 0; k <= n; k++) {
      const t = k / n
      const a = Math.max(0, amp * 0.5 + (r() - 0.5) * amp + (r() < 0.1 ? r() * amp : 0))
      o.push(f(t, a.toFixed(1)))
    }
    return o
  }
  return (
    "polygon(" +
    [
      ...E(20, (t, a) => `${(t * 100).toFixed(1)}% ${a}px`),
      ...E(10, (t, a) => `calc(100% - ${a}px) ${(t * 100).toFixed(1)}%`),
      ...E(20, (t, a) => `${(100 - t * 100).toFixed(1)}% calc(100% - ${a}px)`),
      ...E(10, (t, a) => `${a}px ${(100 - t * 100).toFixed(1)}%`),
    ].join(",") +
    ")"
  )
}

export const CARD_TILT = [-1, 1.2, -0.6, 0.8]
export const CARD_TONES: ServiceTone[] = ["cream", "yellow", "cream", "black"]
