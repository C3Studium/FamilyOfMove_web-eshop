// Opona Family of Move — kreslení jednoho snímku (port `preDraw` z prototypu).
//
// Scéna je SVG jako v prototypu: postaví se jednou do předaného <svg> a pak se
// každý snímek jen přepisují atributy (`draw`). Čas `t` je čas příběhu
// v sekundách (viz `data.ts`); kdy se hraje, drží, letí do hlavičky a končí,
// řídí `Preloader.tsx`.
//
// Úsporná varianta (`lite`, slabé zařízení): bez vlnité hladiny sloupce, bez
// stopy za míčkem, bez duchů a bez kapek — příběh je stejný.

import { palette } from "@/styles/palette.generated"

import {
  BR,
  D,
  HOLE,
  IMPACTS,
  LAUNCH_SWELL,
  LETTERS,
  LINE,
  LP,
  MARK_W,
  PEN_MASK_W,
  PIECES,
  PREC,
  PREC_PTS,
  RAIL,
  RAIL_P,
  S,
  T_LAND,
  WALL_P,
  back,
  bump,
  clamp,
  eIn,
  eOut,
  hB,
  io,
  lerp,
  posAt,
  segAt,
  seg,
  spring,
  swell,
  type Pt,
} from "./data"

const NS = "http://www.w3.org/2000/svg"
// Barva z CSS (`.scene { color: var(--fom-ink) }`) — v tmavém vzhledu světlá.
const INK = "currentColor"
const BALL = palette.fomBall

type Attrs = Record<string, string | number>

function el<K extends keyof SVGElementTagNameMap>(parent: Element, tag: K, attrs: Attrs = {}) {
  const node = document.createElementNS(NS, tag) as SVGElementTagNameMap[K]
  for (const k in attrs) node.setAttribute(k, String(attrs[k]))
  parent.appendChild(node)
  return node
}

/** Zápis atributu jen při změně — scéna přepisuje stovky atributů za snímek. */
function writer() {
  const cache = new WeakMap<Element, Record<string, string>>()
  const set = (node: Element, name: string, value: string | number) => {
    const v = String(value)
    let rec = cache.get(node)
    if (!rec) {
      rec = {}
      cache.set(node, rec)
    }
    if (rec[name] === v) return
    rec[name] = v
    if (v === "") node.removeAttribute(name)
    else node.setAttribute(name, v)
  }
  return set
}

const polyLen = (pts: Pt[]) => {
  let l = 0
  for (let i = 1; i < pts.length; i++) l += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
  return l
}

/** Kde stojí rám 256 × 256 značky na obrazovce (px). */
export type Placement = { x: number; y: number; s: number }

export type FrameInput = {
  /** čas příběhu (s) */
  t: number
  /** kam značka patří: střed obrazovky, nebo cestou do hlavičky */
  stage: Placement
  /** výchozí (vycentrovaná) poloha — pod ní stojí proužek a číslo */
  home: Placement
  /** 0–1 průběh doku (silnější čára a obrys míčku) */
  dockK: number
  /** sekundy čekání na stránku v konečném stavu, jinak -1 */
  idle: number
}

/** Smyčka čekání: míček v „o" jednou za IDLE_CYCLE s poskočí. */
const IDLE_CYCLE = 1.6
const IDLE_REST = 0.5
const IDLE_HOP = 0.38

/** Smí se teď odletět? Ne uprostřed poskoku. */
export const idleQuiet = (idle: number) => {
  if (idle < 0) return true
  const w = (idle % IDLE_CYCLE) - IDLE_REST
  return w < -0.14 || w > IDLE_HOP + 0.3
}

let sceneN = 0

export function buildScene(svg: SVGSVGElement, { lite }: { lite: boolean }) {
  const id = `fompl${++sceneN}`
  const set = writer()
  const defs = el(svg, "defs")

  const stage = el(svg, "g")

  // 0 konstrukce: mřížka a obrys rámu se nakreslí, středová tečka vyskočí
  const guide = el(stage, "g", { fill: "none", stroke: INK, "stroke-opacity": 0.28, "stroke-width": 1.4 })
  const GP = LP
  const guideLines = [
    D([GP(0, 0), GP(1, 0), GP(1, 1), GP(0, 1)], true),
    ...[1 / 3, 0.5, 2 / 3].flatMap((k) => [D([GP(k, 0), GP(k, 1)]), D([GP(0, k), GP(1, k)])]),
  ].map((d) => el(guide, "path", { d, "stroke-dasharray": "4 5", opacity: 0 }))
  const OUTLINE_L = 4 * 94 * Math.SQRT2
  const guideOutline = el(guide, "path", {
    d: D([GP(0, 0), GP(1, 0), GP(1, 1), GP(0, 1)], true),
    "stroke-dasharray": `${OUTLINE_L} ${OUTLINE_L}`,
    "stroke-dashoffset": OUTLINE_L,
  })
  const centre = GP(0.5, 0.5)
  const centreDot = el(stage, "circle", { cx: centre[0], cy: centre[1], r: 0, fill: BALL })

  // 1 značka: tlačení (boule, vlna) pod díly, díly, zábradlí, kapky
  const markG = el(stage, "g")
  const OBS = { fill: "none", stroke: INK, "stroke-width": 2.4, "stroke-linejoin": "round", "stroke-linecap": "round" }
  const pushG = el(markG, "g")
  const bulgeN = el(pushG, "path", OBS)
  const waveN = el(pushG, "path", OBS)
  const grp = el(markG, "g", {
    fill: "none",
    stroke: INK,
    "stroke-width": MARK_W,
    "stroke-linejoin": "round",
    "stroke-linecap": "round",
  })
  const pieces = PIECES.map((pts) => el(grp, "path", { d: D(pts.map((q) => LP(...q))), opacity: 0 }))
  const railN = el(markG, "path", {
    fill: "none",
    stroke: INK,
    "stroke-width": 3,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    opacity: 0,
  })
  const drops = lite ? [] : [0, 1, 2, 3, 4].map(() => el(markG, "circle", { r: 0, fill: INK }))

  // písmena: pero (maska po úsecích), nebo tekutý sloupec (ořez hladinou)
  const letterNodes = LETTERS.map((Lt, j) => {
    if (Lt.segs) {
      const m = el(defs, "mask", { id: `${id}wm${j}`, maskUnits: "userSpaceOnUse", x: -60, y: -60, width: 376, height: 376 })
      const strokes = Lt.segs.map((st) =>
        el(m, "path", {
          d: D([st.a, st.b]),
          fill: "none",
          stroke: "white", // maska: bílá = vidět

          "stroke-width": PEN_MASK_W,
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "stroke-dasharray": `${st.L + 1} ${st.L + 1}`,
          "stroke-dashoffset": st.L,
          visibility: "hidden",
        }),
      )
      return { ref: `url(#${m.id})`, strokes, clip: null as SVGPathElement | null }
    }
    const cp = el(defs, "clipPath", { id: `${id}lw${j}`, clipPathUnits: "userSpaceOnUse" })
    return { ref: `url(#${cp.id})`, strokes: [] as SVGPathElement[], clip: el(cp, "path") }
  })

  // 2 precision čára, stopa, míček, duchové
  const PREC_L = polyLen(PREC_PTS)
  const precLine = el(stage, "path", {
    d: D(PREC_PTS),
    fill: "none",
    stroke: BALL,
    "stroke-linecap": "round",
    "stroke-width": 2,
    "stroke-dasharray": `${PREC_L + 1} ${PREC_L + 1}`,
    "stroke-dashoffset": PREC_L,
    visibility: "hidden",
  })
  const TRACE_N = 22
  const traceG = el(stage, "g", { fill: "none", stroke: BALL, "stroke-linecap": "round" })
  const traceSegs = lite ? [] : Array.from({ length: TRACE_N }, () => el(traceG, "path"))
  const ballG = el(stage, "g")
  const ballImp = el(ballG, "g")
  const ballVel = el(ballImp, "g")
  const ballClip = el(defs, "clipPath", { id: `${id}ball` })
  el(ballClip, "circle", { r: BR })
  const ballFill = el(ballVel, "path", { fill: BALL, "clip-path": `url(#${ballClip.id})` })
  const ballCircle = el(ballVel, "circle", { r: BR, fill: "none", stroke: BALL, "stroke-width": 3 })
  const ghosts = lite
    ? []
    : [0, 1].map(() => el(stage, "circle", { r: BR, fill: "none", stroke: BALL, "stroke-width": 2, opacity: 0 }))

  // 3 proužek načítání (tekutá hrana) a číslo — v souřadnicích obrazovky
  const bar = el(svg, "g", { opacity: 0 })
  const barTrack = el(bar, "rect", { fill: "none", stroke: INK, "stroke-width": 1.6, rx: 5, ry: 5 })
  const barClip = el(defs, "clipPath", { id: `${id}bar`, clipPathUnits: "userSpaceOnUse" })
  const barClipRect = el(barClip, "rect", { rx: 3, ry: 3 })
  const barFill = el(bar, "path", { fill: INK, "clip-path": `url(#${barClip.id})` })
  const hud = el(svg, "text", { fill: INK, "font-size": 16, "letter-spacing": 2, "text-anchor": "start", opacity: 0 })
  hud.style.fontFamily = "var(--fom-font-display)"

  /* ── písmena ── */
  function drawLetters(t: number) {
    LETTERS.forEach((Lt, j) => {
      const x = t - Lt.t0
      const k = clamp(x / Lt.d)
      const nodes = letterNodes[j]
      const open = x > Lt.d + 0.05
      if (Lt.segs) {
        // jedna čelní hrana pera běží všemi tahy písmena za sebou
        const front = Lt.e(clamp((t - Lt.t0) / Lt.d)) * Lt.Ltot
        Lt.segs.forEach((st, si) => {
          const km = clamp((front - st.cum) / st.L)
          const n = nodes.strokes[si]
          set(n, "visibility", km > 0 ? "visible" : "hidden")
          set(n, "stroke-dashoffset", (st.L * (1 - km)).toFixed(2))
        })
        Lt.p.forEach((i) => {
          const n = pieces[i]
          set(n, "opacity", x <= 0 ? 0 : 1)
          set(n, "mask", x <= 0 || open ? "" : nodes.ref)
        })
        return
      }
      // tekutý sloupec: hladina stoupá písmenem, vlní se a usadí
      const lvl = lerp(Lt.y1, Lt.y0, Lt.ease(k))
      let d = ""
      if (x > 0 && !open) {
        const pts: Pt[] = []
        if (lite) {
          pts.push([Lt.x0, lvl], [Lt.x1, lvl])
        } else {
          const amp = (6 * (1 - k) + 1.2) * (k < 1 ? 1 : 0)
          for (let X = Lt.x0; X <= Lt.x1 + 0.1; X += 4) {
            pts.push([X, lvl + amp * (0.62 * Math.sin(X * 0.085 + t * 9 + j) + 0.38 * Math.sin(X * 0.043 - t * 6.3 + j * 2))])
          }
        }
        d = D(pts) + ` L${Lt.x1},${Lt.y1 + 30} L${Lt.x0},${Lt.y1 + 30} Z`
      }
      if (nodes.clip) set(nodes.clip, "d", d)
      Lt.p.forEach((i) => {
        const n = pieces[i]
        set(n, "opacity", x <= 0 ? 0 : 1)
        set(n, "clip-path", x <= 0 || open ? "" : nodes.ref)
      })
    })
  }

  /* ── reakce: poddá se jen díl, kterého se míček dotkne, a dozní ── */
  function drawReactions(t: number) {
    const rec = (x: number, A: number, w = 26, z = 9) => (x <= 0 ? 0 : A * Math.exp(-x * z) * Math.sin(x * w))
    const press = (sg: { t0: number; dur: number }, A: number) => {
      const x = t - sg.t0
      return x > 0 && x < sg.dur ? A * Math.sin((Math.PI * x) / sg.dur) : 0
    }
    const after = (sg: { t0: number; dur: number }, A: number) => rec(t - sg.t0 - sg.dur, -A * 0.45)
    const o = press(S.obounce, 4.5) + after(S.obounce, 4.5) + rec(t - S.stick.t0, 3)
    const moves: Record<number, number> = {
      7: o,
      8: o,
      10: o,
      5: press(S.bal, 2.6) + after(S.bal, 2.6),
      6: -press({ t0: S.climb.t0 - 0.04, dur: 0.08 }, 1.6) + rec(t - S.climb.t0 - 0.04, 1.4),
    }
    for (const key in moves) {
      const dy = moves[key]
      set(pieces[Number(key)], "transform", Math.abs(dy) > 0.03 ? `translate(0 ${dy.toFixed(2)})` : "")
    }

    // F: levý roh se pod míčkem poddá, pak se vyboulí a vyhodí ho
    {
      const L1 = S.launch
      const x = t - L1.t0
      let h = 0
      if (x > 0 && x < L1.dur) h = hB(x / L1.dur)
      else if (x >= L1.dur) h = 24 * Math.exp(-(x - L1.dur) * 7) * Math.cos((x - L1.dur) * 16)
      set(
        bulgeN,
        "d",
        Math.abs(h) > 0.2
          ? swell(LAUNCH_SWELL.a, LAUNCH_SWELL.b, LAUNCH_SWELL.n, (u) => Math.max(h, 0) * Math.exp(-(((u - 0.5) / 0.22) ** 2)))
          : "",
      )
    }

    // zábradlí: sloupky a tyč vyrostou z vodorovného tahu M, prohnou se pod míčkem, zapadnou
    {
      const up =
        back(seg(t, S.ride.t0 + S.ride.dur * 0.55, S.climb.t0 + S.climb.dur * 0.6)) *
        (1 - io(seg(t, S.bal.t0 + 0.05, S.bal.t0 + 0.45)))
      const barK =
        io(seg(t, S.climb.t0 + S.climb.dur * 0.25, S.climb.t0 + S.climb.dur * 0.9)) * (1 - io(seg(t, S.bal.t0, S.bal.t0 + 0.3)))
      const sag =
        4.5 * Math.max(0, spring(t - S.rail.t0)) * (t < S.toWall.t0 + 0.05 ? 1 : 0) +
        (t >= S.rail.t0 && t < S.toWall.t0 ? 2.5 : 0) +
        3 * bump(seg(t, S.rail.t0 + S.rail.dur * 0.55, S.toWall.t0 + 0.04))
      const top = 128 - 8 - (128 - 8 - RAIL.y) * up
      const ph = Math.abs(up) > 0.02 ? RAIL.posts.map((px) => `M${px},121 L${px},${top.toFixed(2)}`).join(" ") : ""
      const yb = (X: number) => top + sag * Math.max(0, 1 - (((X - RAIL_P[0]) / (RAIL.x1 - RAIL.x0)) * 2) ** 2)
      const span = (a0: number, a1: number) => {
        const pts: Pt[] = []
        for (let i = 0; i <= 8; i++) {
          const X = lerp(a0, a1, i / 8)
          pts.push([X, yb(X)])
        }
        return D(pts)
      }
      const [p0, p1] = RAIL.posts
      const mid = (p0 + p1) / 2
      const bh =
        barK > 0.02
          ? barK > 0.98
            ? span(RAIL.x0, RAIL.x1)
            : span(lerp(p0, RAIL.x0, barK), lerp(p0, mid, barK)) + " " + span(lerp(p1, mid, barK), lerp(p1, RAIL.x1, barK))
          : ""
      const visible = up > 0.02 || barK > 0.02
      set(railN, "d", visible ? `${ph} ${bh}`.trim() : "")
      set(railN, "opacity", visible ? 1 : 0)
    }

    // stěna: horní část M se pod nohama vyboulí a pošle míček zpátky
    {
      const x = t - S.kick.t0
      let h = 0
      if (x > -0.06 && x < S.kick.dur) h = -3 * clamp((x + 0.06) / 0.06)
      else if (x >= S.kick.dur) h = 10 * Math.exp(-(x - S.kick.dur) * 7) * Math.cos((x - S.kick.dur) * 15)
      set(
        waveN,
        "d",
        Math.abs(h) > 0.3
          ? swell([128, 38], [128, 70], [1, 0], (v) => Math.max(h, 0) * Math.exp(-(((lerp(38, 70, v) - WALL_P[1]) / 9) ** 2)))
          : "",
      )
    }

    // dopad: „o" chytí míček s malým šplouchnutím
    if (drops.length) {
      const x = t - S.stick.t0
      const k = clamp(x / 0.55)
      drops.forEach((dot, i) => {
        if (x <= 0 || k >= 1) {
          set(dot, "r", 0)
          return
        }
        const ang = -Math.PI / 2 + (i - 2) * 0.55
        const v = 70 + i * 9
        set(dot, "cx", (HOLE[0] + Math.cos(ang) * v * x).toFixed(2))
        set(dot, "cy", (HOLE[1] + Math.sin(ang) * v * x + 260 * x * x).toFixed(2))
        set(dot, "r", (2.4 * (1 - k)).toFixed(2))
      })
    }
  }

  /* ── jeden snímek ── */
  function draw({ t, stage: at, home, dockK, idle }: FrameInput) {
    set(stage, "transform", `translate(${at.x.toFixed(2)} ${at.y.toFixed(2)}) scale(${at.s.toFixed(4)})`)

    // 0 konstrukce
    const guideOut = 1 - seg(t, T_LAND + 0.6, T_LAND + 1.2)
    guideLines.forEach((n, i) => set(n, "opacity", (eOut(seg(t, i * 0.04, i * 0.04 + 0.4)) * 0.4 * guideOut).toFixed(3)))
    set(guideOutline, "stroke-dashoffset", (OUTLINE_L * (1 - io(seg(t, 0, 0.55)))).toFixed(1))
    set(guideOutline, "opacity", (0.4 * guideOut).toFixed(3))
    set(centreDot, "r", (3.5 * back(seg(t, 0.1, 0.3)) * (1 - eIn(seg(t, 0.5, 0.7)))).toFixed(2))

    // 1 díly a překážky
    drawLetters(t)
    drawReactions(t)

    // 2 míček: poloha z trasy, tvar ze skutečné rychlosti, pružiny při nárazu
    const vis = t >= LINE[0].t0 ? 1 : 0
    let p = posAt(t)
    const dt = 0.01
    const q0 = posAt(t - dt)
    const q1 = posAt(t + dt)
    const vx = (q1[0] - q0[0]) / (2 * dt)
    const vy = (q1[1] - q0[1]) / (2 * dt)
    const speed = Math.hypot(vx, vy)
    const sgNow = segAt(t)
    const stretch = clamp(speed / 900) * (sgNow.air ? 0.4 : 0.22)
    const vAng = speed > 1 ? Math.atan2(vy, vx) * 57.3 : 0
    let imp = { a: 0, n: 90 }
    for (const I of IMPACTS) {
      const v = I.a * spring(t - I.t)
      if (Math.abs(v) > Math.abs(imp.a)) imp = { a: v, n: I.n }
    }
    // přikrčení těsně před každým odrazem
    const pre1 =
      bump(seg(t, S.obounce.t0 + 0.02, S.ride.t0 + 0.02)) * 0.24 +
      bump(seg(t, S.ride.t0 + S.ride.dur * 0.82, S.climb.t0 + 0.03)) * 0.3 +
      bump(seg(t, S.rail.t0 + 0.1, S.toWall.t0 + 0.03)) * 0.24 +
      bump(seg(t, S.kick.t0 - 0.02, S.toEdge.t0 + 0.02)) * 0.24
    const pre2 = bump(seg(t, S.bal.t0 + 0.1, S.prec.t0 + 0.03)) * 0.34
    let sq = imp.a + pre1 + pre2

    // čekání na stránku: míček v „o" jednou za čas poskočí a zase dopadne
    if (idle >= 0) {
      const w = (idle % IDLE_CYCLE) - IDLE_REST
      const u = clamp(w / IDLE_HOP)
      const hop = w > 0 && w < IDLE_HOP ? 9 * 4 * u * (1 - u) : 0
      p = [HOLE[0], HOLE[1] - hop]
      sq += bump(seg(w, -0.14, 0)) * 0.28 + 0.5 * spring(w - IDLE_HOP)
      imp = { a: imp.a, n: 90 }
    }

    set(ballG, "transform", `translate(${p[0].toFixed(2)} ${p[1].toFixed(2)}) scale(${vis})`)
    const sqc = clamp(sq, -0.35, 0.5)
    set(
      ballImp,
      "transform",
      `rotate(${imp.n}) translate(${(BR * sqc).toFixed(2)} 0) scale(${(1 - sqc).toFixed(3)} ${(1 + sqc * 0.75).toFixed(3)}) rotate(${-imp.n})`,
    )
    set(ballVel, "transform", `rotate(${vAng.toFixed(1)}) scale(${(1 + stretch).toFixed(3)} ${(1 - stretch * 0.55).toFixed(3)})`)

    // v „o" se míček naplní žlutou, jako tekutina, která stavěla logo
    {
      const k = io(seg(t, S.rest.t0 + 0.04, S.rest.t0 + 0.42))
      if (k <= 0) set(ballFill, "d", "")
      else {
        const lvl = BR - 2 * BR * k - 1
        const pts: Pt[] = []
        for (let x = -BR; x <= BR + 0.01; x += 2) pts.push([x, lvl + 1.2 * (1 - k) * Math.sin(x * 0.7 + t * 14)])
        set(ballFill, "d", D(pts) + ` L${BR},${BR + 1} L${-BR},${BR + 1} Z`)
      }
    }

    // stopa za míčkem: posledních ~0,5 s trasy, slábne a řídne
    if (traceSegs.length) {
      const span = 0.5
      const moving = vis && !sgNow.stick && idle < 0
      for (let i = 0; i < TRACE_N; i++) {
        const n = traceSegs[i]
        const ta = t - (span * (i + 1)) / TRACE_N
        const tb = t - (span * i) / TRACE_N
        if (!moving || ta < LINE[0].t0) {
          set(n, "d", "")
          continue
        }
        const a = posAt(ta)
        const b = posAt(tb)
        const f = 1 - i / TRACE_N
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.35 || Math.hypot(p[0] - b[0], p[1] - b[1]) < BR * 0.9) {
          set(n, "d", "")
          continue
        }
        set(n, "d", `M${a[0].toFixed(2)},${a[1].toFixed(2)} L${b[0].toFixed(2)},${b[1].toFixed(2)}`)
        set(n, "stroke-width", (0.6 + 4.4 * f * f).toFixed(2))
        set(n, "opacity", (0.55 * f).toFixed(3))
      }
      set(traceG, "opacity", (1 - seg(t, S.rest.t0, S.rest.t0 + 0.25)).toFixed(3))
    }

    // duchové jen na rychlých úsecích
    ghosts.forEach((g, i) => {
      const q = posAt(t - 0.03 * (i + 1))
      set(g, "cx", q[0].toFixed(2))
      set(g, "cy", q[1].toFixed(2))
      set(g, "opacity", sgNow.fast && vis && idle < 0 ? (0.22 - i * 0.1).toFixed(2) : 0)
    })

    // precision čára zůstává: od teď je součástí loga
    {
      const u = clamp((t - PREC.t0) / PREC.dur)
      set(precLine, "visibility", u > 0 ? "visible" : "hidden")
      set(precLine, "stroke-dashoffset", (PREC_L * (1 - u)).toFixed(2))
      set(precLine, "stroke-width", (2 + 2.2 * dockK).toFixed(2))
    }
    set(ballCircle, "stroke-width", (2.6 + dockK).toFixed(2))

    // proužek a číslo pod značkou
    {
      const s = home.s
      const cx = home.x + 128 * s
      const bw = 200 * s * 0.9
      const bh = 9
      const bx = cx - bw / 2 - 22
      const by = home.y + 256 * s + 18
      set(barTrack, "x", bx.toFixed(1))
      set(barTrack, "y", by.toFixed(1))
      set(barTrack, "width", bw.toFixed(1))
      set(barTrack, "height", bh)
      set(barClipRect, "x", (bx + 2.5).toFixed(1))
      set(barClipRect, "y", (by + 2.5).toFixed(1))
      set(barClipRect, "width", (bw - 5).toFixed(1))
      set(barClipRect, "height", bh - 5)
      const prog = clamp(t / T_LAND)
      const slosh = prog >= 1 ? Math.exp(-(t - T_LAND) * 6) * Math.sin((t - T_LAND) * 22) * 4 : 0
      const xe = bx + 2.5 + (bw - 5) * prog + slosh
      let d = `M${bx.toFixed(1)},${by - 2} L${xe.toFixed(1)},${by - 2}`
      const wave = lite ? 0 : 3.2 * (prog < 1 ? 1 : 0.3)
      for (let yy = by - 2; yy <= by + bh + 2; yy += lite ? bh + 4 : 1) {
        d += ` L${(xe + wave * Math.sin(yy * 0.9 + t * 14)).toFixed(2)},${yy.toFixed(1)}`
      }
      d += ` L${bx.toFixed(1)},${(by + bh + 2).toFixed(1)} Z`
      set(barFill, "d", d)
      const shown = seg(t, 0.05, 0.25) * (1 - seg(t, T_LAND + 0.05, T_LAND + 0.3))
      set(bar, "opacity", shown.toFixed(3))
      set(hud, "x", (cx + 200 * s * 0.45 + 4).toFixed(1))
      set(hud, "y", (by + 10).toFixed(1))
      set(hud, "opacity", (1 - seg(t, T_LAND + 0.05, T_LAND + 0.3)).toFixed(3))
      const text = String(Math.round(100 * prog)).padStart(3, "0")
      if (hud.textContent !== text) hud.textContent = text
    }
  }

  function destroy() {
    while (svg.firstChild) svg.removeChild(svg.firstChild)
  }

  return { draw, destroy }
}

export type Scene = ReturnType<typeof buildScene>

