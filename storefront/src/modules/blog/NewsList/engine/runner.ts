/**
 * Stroj výpisu aktualit — port `createLoopEngine()` z prototypu 02-aktuality.
 *
 * Řízený časem: `draw(T)`. Napsaný jazykem preloaderu a přechodu:
 * - Jen při načtení: písmena nadpisu AKTUALITY vyjedou jedno po druhém, jak
 *   je žlutý traceur přebíhá (seskok, poskoky, skok přes písmeno), a doskočí
 *   jako tečka za slovem, která se vyplní.
 * - Pak traceur navždy běhá po blocích: seskoky, kočky na hranu, běh po
 *   zdi, přeskoky a přesné skoky se žlutou čárou; blok pod dopadem povolí
 *   a srovná se. (Prototyp má v kódu ještě překážky — tekutý sloup,
 *   zábradlí, hrb, cákanec —, ale nikde je nevolá; port je vynechává.)
 * - Nic se neodkrývá scrollem. Jeden míček; drží se obrazovky (horní hrana
 *   ho shodí do záběru, dolní ho vyhodí zpátky nahoru).
 *
 * Imperativně nad SVG (desítky prvků za sekundu, které React nemá znát).
 */

import { COLORS } from "./draw"

const NS = "http://www.w3.org/2000/svg"

type P = [number, number]
type Attrs = Record<string, string | number>

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v))
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const seg = (t: number, a: number, b: number) => clamp((t - a) / (b - a))
const eOut = (x: number) => 1 - Math.pow(1 - x, 3)
const io = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)
const bump = (x: number) => Math.sin(Math.PI * clamp(x))
const springF = (x: number) => (x < 0 ? 0 : Math.exp(-x * 7) * Math.cos(x * 24))
const par = (a: P, b: P, h: number, u: number): P => [lerp(a[0], b[0], u), lerp(a[1], b[1], u) - 4 * h * u * (1 - u)]

function el<K extends keyof SVGElementTagNameMap>(p: Element, tag: K, a: Attrs = {}): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag)
  for (const key in a) e.setAttribute(key, String(a[key]))
  p.appendChild(e)
  return e
}
const set = (e: Element, a: Attrs) => {
  for (const key in a) e.setAttribute(key, String(a[key]))
}

/** Blok tak, jak ho stroj vidí (souřadnice v ploše stránky). */
export type Block = {
  el: HTMLElement
  x: number
  y: number
  w: number
  h: number
  cx: number
  dy: number
  vy: number
}

type Seg = { t0: number; dur: number; pos: (u: number) => P; kind: string }
type Contact = { t: number; blk: Block | null; amp: number; n: number; _r?: 1; _d?: 1 }
type Label = { t: number; text: string; x: number; y: number; n?: SVGTextElement | null }
type Ext = {
  t0?: number
  tEnd: number
  n?: Element | Element[] | null
  L?: number
  render: (T: number, tm: number) => void
}

export type EngineOptions = {
  /** Plocha stránky (souřadnice bloků i slov jsou vůči ní). */
  stage: HTMLElement
  ov: SVGSVGElement
  wsvg: SVGSVGElement
  blocks: Block[]
  /** Nadpisy (první = úvodní h1, druhý = slovo pod archivem). */
  words: { el: HTMLElement; text: string }[]
  k: number
  mobile: boolean
  reduce: boolean
  /** Viditelný pruh plochy (bez hlavičky a spodní lišty). */
  view: () => { top: number; bot: number }
  /** Každý dopad pošle vlnu přes mřížku pozadí. */
  ripple: (x: number, y: number, amp: number) => void
  /** Názvy triků (`seskok`, `kočka`…), aby šly přeložit. */
  tricks: Record<string, string>
  cls: { lbl: string; tw: string }
}

export function createLoopEngine(o: EngineOptions) {
  const { stage, ov, wsvg, k, mobile, reduce, view } = o
  const C = { ball: COLORS.ball, line: COLORS.line }
  const PW = stage.offsetWidth
  const PH = stage.offsetHeight
  for (const s of [ov, wsvg]) {
    s.setAttribute("viewBox", `0 0 ${PW} ${PH}`)
    s.style.height = `${PH}px`
    s.innerHTML = ""
  }
  const R = Math.max(7, 9 * k)
  const SPEED = mobile ? 300 : 360 * k + 80
  const K = Math.max(0.75, k)
  const pr = stage.getBoundingClientRect()
  const B = o.blocks
  const trick = (key: string) => o.tricks[key] ?? key

  const inView = (b: Block, v = view()) => b.y > v.top + R * 4 && b.y < v.bot - 50
  const gPrec = el(ov, "g")
  const gT = el(ov, "g")
  const gBall = el(ov, "g")
  const gL = el(ov, "g", { fill: C.line })

  /* ---- nadpisy (Anton), změřené jako v přechodu ---- */
  const ctx = document.createElement("canvas").getContext("2d")
  const words = o.words.map((W, si) => {
    const d = W.el
    const r = d.getBoundingClientRect()
    const fs = parseFloat(getComputedStyle(d).fontSize) || 100
    const left = r.left - pr.left
    const topY = r.top - pr.top
    const text = W.text
    const g = el(wsvg, "g")
    const meas = el(g, "text", {
      x: left,
      y: 0,
      style: `font-family:Anton,Impact,sans-serif;font-size:${fs}px;letter-spacing:${fs * 0.02}px`,
    })
    meas.textContent = text
    const bb = meas.getBBox()
    const base = topY - bb.y * 0.86
    const chars = Array.from(text)
    const xs = chars.map((_, i) => meas.getStartPositionOfChar(i).x)
    const ws = chars.map((_, i) => meas.getExtentOfChar(i).width)
    meas.remove()
    if (ctx) ctx.font = `${fs}px Anton, Impact, sans-serif`
    const uid = `fom-w${si}`
    const defs = el(g, "defs")
    const letters = chars.map((ch, i) => {
      const cp = el(defs, "clipPath", { id: `${uid}l${i}` })
      const rect = el(cp, "rect", { x: xs[i] - 4, width: ws[i] + 8, y: base + 4, height: 0 })
      const t = el(g, "text", {
        x: xs[i],
        y: base,
        fill: C.line,
        "fill-opacity": 0.62,
        class: o.cls.tw,
        style: `font-family:Anton,Impact,sans-serif;font-size:${fs}px;animation-delay:${(4 + i * 0.14).toFixed(2)}s`,
        "clip-path": `url(#${uid}l${i})`,
      })
      t.textContent = ch
      const asc = (ctx && ctx.measureText(ch).actualBoundingBoxAscent) || fs * 0.8
      const tp = base - asc
      return { rect, top: tp, cx: xs[i] + ws[i] / 2, h: base + 4 - (tp - 3), rise: -1 }
    })
    const last = chars.length - 1
    const Rd = fs * 0.085
    const dotX = xs[last] + ws[last] + fs * 0.06 + Rd
    const dot: P = [dotX, base - Rd]
    const dotFill = el(g, "circle", { cx: dot[0], cy: dot[1], r: 0, fill: C.ball })
    return { letters, dot, Rd, dotFill, fs, base, fillAt: -1 }
  })
  const covered = (p: P) => B.some((b) => p[0] > b.x - R && p[0] < b.x + b.w + R && p[1] > b.y - R && p[1] < b.y + b.h + R)

  /* ---- stav trasy ---- */
  const segs: Seg[] = []
  const contacts: Contact[] = []
  const exts: Ext[] = []
  const labels: Label[] = []
  let tP = 0
  let cur: Block | null = null
  let prev: Block | null = null
  let PX = 0
  let introEnd = 0
  const top = (b: Block) => b.y - R
  const add = (dur: number, pos: (u: number) => P, kind: string) => {
    segs.push({ t0: tP, dur, pos, kind })
    tP += dur
  }
  const arc = (p0: P, p1: P, h: number, kind = "air", dur?: number) => {
    const d = Math.hypot(p1[0] - p0[0], p1[1] - p0[1])
    const dd = dur || clamp(0.3 + d / (SPEED * 1.4), 0.34, 1.05)
    add(dd, (u) => par(p0, p1, h, u), kind)
    return dd
  }
  const run = (x1: number) => {
    const x0 = PX
    const y = top(cur as Block)
    add(Math.max(0.05, Math.abs(x1 - x0) / SPEED), (u) => [lerp(x0, x1, u), y], "run")
    PX = x1
  }
  const say = (key: string, x: number, y: number) => labels.push({ t: tP, text: trick(key), x, y })
  const hit = (blk: Block | null, amp: number, n = 90) => contacts.push({ t: tP, blk, amp, n })
  const land = (b: Block, x: number, amp = 1) => {
    hit(b, amp)
    prev = cur
    cur = b
    PX = x
  }
  const blocksHit = (x0: number, x1: number, y0: number, y1: number, skip: Block[]) =>
    B.some((c) => !skip.includes(c) && c.x < x1 && c.x + c.w > x0 && c.y < y1 && c.y + c.h > y0)

  /* ---- překážky (slovník preloaderu) ---- */
  const mk = (spec: Ext) => {
    exts.push(spec)
    return spec
  }
  // žlutá čára přesného skoku: kreslí se za míčkem, chvíli zůstane, zmizí
  function precLine(p0: P, p1: P, h: number, t0: number, dur: number, ease?: (x: number) => number) {
    return mk({
      t0,
      tEnd: t0 + dur + 1.8,
      render(T) {
        if (!this.n) {
          let d = ""
          for (let i = 0; i <= 40; i++) {
            const q = par(p0, p1, h, i / 40)
            d += (i ? "L" : "M") + q[0].toFixed(1) + " " + q[1].toFixed(1)
          }
          const n = el(gPrec, "path", {
            d,
            fill: "none",
            stroke: C.ball,
            "stroke-width": Math.max(1.6, R * 0.25),
            "stroke-linecap": "round",
          })
          this.n = n
          this.L = n.getTotalLength()
        }
        const L = this.L as number
        const u = clamp((T - t0) / dur)
        const e = ease ? ease(u) : u
        set(this.n as Element, {
          "stroke-dasharray": `${L + 1} ${L + 1}`,
          "stroke-dashoffset": (L * (1 - e)).toFixed(1),
          opacity: (1 - seg(T, t0 + dur + 0.9, t0 + dur + 1.7)).toFixed(3),
        })
      },
    })
  }
  const edge = (blk: Block, side: number) => (side > 0 ? blk.x + blk.w + R * 0.3 : blk.x - R * 0.3)

  type Cand = {
    b: Block
    dy: number
    dir: number
    gap: number
    ov: number
    around: { side: number; room: number } | null
    ok: boolean
    cost: number
  }
  function exec(c: Cand, lxo: number | null) {
    const A = cur as Block
    const b = c.b
    if (c.around) {
      const s2 = c.around.side
      run(edge(A, s2))
      const room = c.around.room
      const lx = clamp(
        s2 > 0 ? A.x + A.w + Math.min(room * 0.5, R * 3 + room * 0.3) : A.x - Math.min(room * 0.5, R * 3 + room * 0.3),
        b.x + R,
        b.x + b.w - R
      )
      say("seskok", PX, top(A))
      arc([PX, top(A)], [lx, top(b)], Math.min(26, R * 2.2), "drop")
      land(b, lx, 1.1)
      return
    }
    if (c.dy < -55) {
      const rise = -c.dy
      let lx =
        c.dir > 0
          ? Math.min(A.x + A.w - R * 2, Math.max(PX, c.ov > 0 ? b.x + b.w + R * 3 : A.x + A.w - R * 2))
          : Math.max(A.x + R * 2, Math.min(PX, c.ov > 0 ? b.x - R * 3 : A.x + R * 2))
      if (c.ov > 0 && b.y + b.h < A.y) {
        const rr = A.x + A.w - (b.x + b.w)
        const rl = b.x - A.x
        lx = rr >= rl ? clamp(b.x + b.w + R * 2.6, A.x + R * 2, A.x + A.w - R * 2) : clamp(b.x - R * 2.6, A.x + R * 2, A.x + A.w - R * 2)
      }
      if (lxo != null) lx = lxo
      const nearX = lx > b.cx ? b.x + b.w - Math.min(b.w * 0.22, 70) : b.x + Math.min(b.w * 0.22, 70)
      const tx = lxo != null ? clamp(lx, b.x + Math.min(b.w * 0.2, 60), b.x + b.w - Math.min(b.w * 0.2, 60)) : nearX
      const side = lx >= b.x + b.w ? 1 : lx <= b.x ? -1 : 0
      const wx = side > 0 ? b.x + b.w + R : b.x - R
      const tx2 = side > 0 ? b.x + b.w - Math.min(b.w * 0.25, 70) : b.x + Math.min(b.w * 0.25, 70)
      if (side !== 0 && Math.abs(lx - wx) > R * 1.5 && rise > 120 * K && (Math.random() < 0.75 || lxo != null)) {
        if (rise <= 260 * K || b.h < R * 6) {
          // KOČKA: dolet na zeď, chycení hrany, vylézt nahoru
          run(lx)
          const wy = b.y + R * 1.1
          say("kocka", lx, top(A))
          arc([lx, top(A)], [wx, wy], Math.max(26, (top(A) - wy) * 0.22 + 26))
          hit(b, 0.45, side > 0 ? 0 : 180)
          add(0.2, (u) => [wx, wy + 1.6 * K * Math.sin(Math.PI * u)], "hang")
          {
            const p0: P = [wx, wy]
            const p1: P = [tx2, top(b)]
            const hh = R * 2.4
            add(0.38, (u) => [lerp(p0[0], p1[0], u * u * u), lerp(p0[1], p1[1], u) - 4 * hh * u * (1 - u)], "air")
          }
          land(b, tx2, 0.6)
          return
        }
        // BĚH PO ZDI: nízko na zeď, nahoru po ní, přes hranu
        const wy0 = Math.max(b.y + R * 2.5, top(A) - 110 * K)
        if (wy0 < b.y + b.h - R) {
          run(lx)
          say("beh", lx, top(A))
          arc([lx, top(A)], [wx, wy0], Math.max(22, (top(A) - wy0) * 0.2 + 22))
          hit(b, 0.4, side > 0 ? 0 : 180)
          const up = clamp((wy0 - (b.y - R)) / (SPEED * 1.15), 0.2, 0.55)
          add(up, (u) => [wx, lerp(wy0, b.y - R * 1.3, 1 - Math.pow(1 - u, 2))], "wall")
          arc([wx, b.y - R * 1.3], [tx2, top(b)], R * 1.8, "air", 0.3)
          land(b, tx2, 0.6)
          return
        }
      }
      // obyčejný skok nahoru
      run(lx)
      say(rise > 150 * K ? "vyskok" : "skok", lx, top(A))
      const ceilH = (() => {
        const xa = Math.min(lx, tx) - R
        const xb = Math.max(lx, tx) + R
        const low = Math.min(top(A), top(b))
        let ceil = -1e9
        B.forEach((q) => {
          if (q !== A && q !== b && q.x < xb && q.x + q.w > xa && q.y + q.h < low + R) ceil = Math.max(ceil, q.y + q.h)
        })
        return low - ceil - R * 1.2
      })()
      const h = Math.min(rise * 0.5 + 40 * K, Math.max(rise * 0.27, ceilH + rise * 0.5))
      arc([lx, top(A)], [tx, top(b)], h, "air", clamp(0.42 + Math.sqrt(rise + h) / (mobile ? 32 : 40), 0.45, 1.05))
      land(b, tx)
      return
    }
    if (c.dy > 55) {
      const s2 = c.dir
      run(edge(A, s2))
      const lx =
        s2 > 0
          ? clamp(Math.max(PX + 50, b.x + R * 2), b.x + R, b.x + b.w - R)
          : clamp(Math.min(PX - 50, b.x + b.w - R * 2), b.x + R, b.x + b.w - R)
      const big = c.dy > 180 * K
      say(big ? "seskok" : "dopad", PX, top(A))
      arc([PX, top(A)], [lx, top(b)], Math.min(30, R * 2.6), "drop")
      land(b, lx, big ? 1.1 : 0.8)
      if (big) {
        const rx = clamp(lx + s2 * R * 5, b.x + R, b.x + b.w - R)
        say("kotoul", lx, b.y)
        run(rx)
      }
      return
    }
    // v rovině: přesný skok (žlutá čára chvíli zůstane), nebo skok přes mezeru z rozběhu
    const far = c.gap > SPEED * 0.35
    const lx = c.dir > 0 ? A.x + A.w - R * 1.2 : A.x + R * 1.2
    run(lx)
    const tx = c.dir > 0 ? b.x + Math.min(b.w * 0.2, 60) : b.x + b.w - Math.min(b.w * 0.2, 60)
    const h = (far ? 46 : 30) + Math.abs(c.dy) * 0.3 + c.gap * 0.08
    say(far ? "preskok" : "presny", lx, top(A))
    const t0 = tP
    const d = arc([lx, top(A)], [tx, top(b)], h, "air")
    if (!far) precLine([lx, top(A)], [tx, top(b)], h, t0, d)
    land(b, tx)
  }
  function clean(from: number) {
    for (let i = from; i < segs.length; i++) {
      const sg = segs[i]
      for (let u = 0; u <= 1.0001; u += 0.04) {
        const p = sg.pos(Math.min(1, u))
        const m = R * 0.4
        for (const b of B) if (p[0] > b.x - m && p[0] < b.x + b.w + m && p[1] > b.y - R * 0.15 && p[1] < b.y + b.h + m) return false
      }
    }
    return true
  }
  type Snap = { n: number; e: number; c: number; l: number; tP: number; cur: Block | null; prev: Block | null; PX: number }
  const snap = (): Snap => ({ n: segs.length, e: exts.length, c: contacts.length, l: labels.length, tP, cur, prev, PX })
  const restore = (s0: Snap) => {
    segs.length = s0.n
    exts.splice(s0.e).forEach((x) => kill(x))
    contacts.length = s0.c
    labels.splice(s0.l).forEach((L) => L.n && L.n.remove())
    tP = s0.tP
    cur = s0.cur
    prev = s0.prev
    PX = s0.PX
  }
  function planOne() {
    const A = cur as Block
    const v = view()
    const aIn = inView(A, v)
    const cand: Cand[] = B.filter((b) => b !== A)
      .map((b) => {
        const dy = b.y - A.y
        const dir = b.cx >= PX ? 1 : -1
        const gap = dir > 0 ? b.x - (A.x + A.w) : A.x - (b.x + b.w)
        const ov = Math.min(A.x + A.w, b.x + b.w) - Math.max(A.x, b.x)
        let ok = true
        let around: Cand["around"] = null
        if (ov > 0 && b.y > A.y + A.h * 0.5) {
          const rr = b.x + b.w - (A.x + A.w)
          const rl = A.x - b.x
          const side = rr >= rl ? 1 : -1
          const room = Math.max(rr, rl)
          if (room > R * 4) around = { side, room }
          else ok = false
        }
        if (ov > 0 && b.y + b.h < A.y + 4) {
          const rr = A.x + A.w - (b.x + b.w)
          const rl = b.x - A.x
          if (Math.max(rr, rl) < R * 5) ok = false
        }
        const vc = (v.top + v.bot) / 2
        const bin = inView(b, v)
        const cost =
          Math.hypot(b.cx - A.cx, (b.y - A.y) * 1.2) + (b === prev ? 500 : 0) + Math.random() * 320 + (bin ? 0 : 1400) + (!aIn ? Math.abs(b.y - vc) * 1.5 : 0)
        return { b, dy, dir, gap, ov, around, ok, cost }
      })
      .filter((c) => c.ok)
      .sort((p, q) => p.cost - q.cost)
    const tries: [Cand, number | null][] = []
    cand.slice(0, 6).forEach((c) => tries.push([c, null]))
    cand.slice(0, 6).forEach((c) => {
      if (c.dy < -55) {
        const xs: number[] = []
        for (let i = 0; i <= 8; i++) xs.push(A.x + R * 2 + ((A.w - R * 4) * i) / 8)
        xs.sort((p, q) => Math.abs(p - c.b.cx) - Math.abs(q - c.b.cx))
        xs.forEach((x) => tries.push([c, x]))
      }
    })
    for (const [c, lxo] of tries) {
      const s0 = snap()
      exec(c, lxo)
      if (clean(s0.n)) return
      restore(s0)
    }
    run(Math.abs(PX - A.x) > Math.abs(PX - (A.x + A.w)) ? A.x + R * 2 : A.x + A.w - R * 2)
  }
  // z místa, které není blok (vršek písmene / tečka): skok na viditelný blok
  function leaveFrom(p: P, gy: number) {
    const v = view()
    const vis = B.filter((b) => inView(b, v)).sort((a, b) => Math.hypot(a.cx - p[0], a.y - p[1]) - Math.hypot(b.cx - p[0], b.y - p[1]))
    for (const b of vis) {
      for (const tx of [b.x + Math.min(b.w * 0.2, 60), b.x + b.w - Math.min(b.w * 0.2, 60), b.cx]) {
        const s0 = snap()
        const rise = p[1] - top(b)
        arc(p, [tx, top(b)], Math.max(40, rise * 0.5 + 40), "air", clamp(0.45 + Math.sqrt(Math.max(0, rise) + 60) / 40, 0.5, 1.1))
        cur = b
        PX = tx
        hit(b, 1)
        if (clean(s0.n)) {
          say("vyskok", p[0], gy - R)
          return true
        }
        restore(s0)
      }
    }
    return false
  }
  function enter(T: number) {
    const v = view()
    const vis = B.filter((b) => inView(b, v)).sort((p, q) => p.y - q.y)
    if (!vis.length) return false
    let b: Block | null = null
    let x = 0
    let S0 = 0
    for (const c of vis) {
      const xs: number[] = []
      for (let i = 0; i <= 14; i++) xs.push(c.x + R * 1.2 + ((c.w - R * 2.4) * i) / 14)
      xs.sort((p, q) => Math.abs(p - c.cx) - Math.abs(q - c.cx))
      for (const xx of xs) {
        let y0 = v.top - 30
        B.forEach((q) => {
          if (q !== c && q.x < xx + R * 1.05 && q.x + q.w > xx - R * 1.05 && q.y < v.top && q.y + q.h > y0 - R) y0 = q.y + q.h + R * 1.2
        })
        if (y0 < c.y - R * 1.5 && !blocksHit(xx - R * 1.05, xx + R * 1.05, y0 - R, c.y - 1, [c])) {
          b = c
          x = xx
          S0 = y0
          break
        }
      }
      if (b) break
    }
    if (!b) return false
    segs.length = 0
    tP = T
    cur = b
    prev = null
    PX = x
    arc([x, S0], [x, top(b)], 4, "push", clamp(0.35 + (top(b) - S0) / 1400, 0.4, 0.9))
    hit(b, 0.8)
    say("seskok", x, v.top + 40)
    return true
  }

  /* ---- drží se obrazovky: okraje záběru míček postrkují ---- */
  function cutAt(T: number) {
    const p = posAt(T)
    let i = segs.findIndex((s) => T < s.t0 + s.dur)
    if (i < 0) i = segs.length - 1
    const s0 = segs[i]
    if (s0 && T > s0.t0) {
      const f = s0.pos
      const k2 = (T - s0.t0) / s0.dur
      segs[i] = { ...s0, dur: T - s0.t0, pos: (u) => f(u * k2) }
      segs.length = i + 1
    } else segs.length = Math.max(0, i)
    for (let j = contacts.length - 1; j >= 0; j--) if (contacts[j].t > T) contacts.splice(j, 1)
    for (let j = exts.length - 1; j >= 0; j--) if ((exts[j].t0 || 0) > T) exts.splice(j, 1)
    for (let j = labels.length - 1; j >= 0; j--) if (labels[j].t > T) labels.splice(j, 1)
    tP = T
    PX = p[0]
    return p
  }
  // přerušení nahradí plán, jen když najde čistý pohyb; jinak starý plán zůstane
  function interrupt(T: number, fn: (T: number) => boolean) {
    const bk = { segs: segs.slice(), contacts: contacts.slice(), exts: exts.slice(), labels: labels.slice(), tP, cur, prev, PX }
    if (fn(T)) {
      bk.exts.forEach((x) => {
        if (!exts.includes(x)) kill(x)
      })
      bk.labels.forEach((L) => {
        if (!labels.includes(L) && L.n) L.n.remove()
      })
      return true
    }
    segs.length = 0
    segs.push(...bk.segs)
    contacts.length = 0
    contacts.push(...bk.contacts)
    exts.length = 0
    exts.push(...bk.exts)
    labels.length = 0
    labels.push(...bk.labels)
    tP = bk.tP
    cur = bk.cur
    prev = bk.prev
    PX = bk.PX
    return false
  }
  const G = 2600 * Math.max(0.8, k) // gravitace postrčených pádů (px/s²)
  // horní hrana záběru míček shodí: spadne na blok, který je vidět
  function pushDown(T: number) {
    const v = view()
    const p = cutAt(T)
    const A = B.find((b) => Math.abs(top(b) - p[1]) < 2 && p[0] >= b.x - R && p[0] <= b.x + b.w + R) || null
    const vis = B.filter((b) => inView(b, v) && b.y > p[1] + R).sort(
      (a, b) => Math.abs(a.y - (v.top + (v.bot - v.top) * 0.35)) - Math.abs(b.y - (v.top + (v.bot - v.top) * 0.35))
    )
    for (const b of vis) {
      const txs = [clamp(p[0], b.x + R * 2, b.x + b.w - R * 2)]
      for (let i = 0; i <= 10; i++) txs.push(b.x + R * 1.2 + ((b.w - R * 2.4) * i) / 10)
      for (const tx of txs) {
        const s0 = snap()
        let q = p
        // stojí na bloku: nejdřív sejít z bližší hrany
        if (A && Math.abs(p[1] - top(A)) < 2 && tx > A.x - R && tx < A.x + A.w + R) {
          const e2 = Math.abs(tx - A.x) < Math.abs(tx - (A.x + A.w)) ? A.x - R * 0.3 : A.x + A.w + R * 0.3
          const a0 = p[0]
          add(Math.max(0.06, Math.abs(e2 - p[0]) / (SPEED * 1.6)), (u) => [lerp(a0, e2, u), p[1]], "run")
          q = [e2, p[1]]
        }
        const dy = top(b) - q[1]
        const dur = clamp(Math.sqrt((2 * Math.max(dy, 10)) / G) + 0.08, 0.25, 1.1)
        arc(q, [tx, top(b)], Math.min(12, R * 1.2), "push", dur)
        cur = b
        prev = A
        PX = tx
        hit(b, 1)
        if (clean(s0.n)) {
          say("seskok", q[0], q[1])
          return true
        }
        restore(s0)
      }
    }
    return false
  }
  // scroll nahoru: míček vyletí zpátky na blok v záběru
  function boostUp(T: number, center?: boolean) {
    const v = view()
    const p = cutAt(T)
    const A = B.find((b) => Math.abs(top(b) - p[1]) < 2 && p[0] >= b.x - R && p[0] <= b.x + b.w + R) || null
    const mid = v.top + (v.bot - v.top) * 0.42
    const vis = B.filter((b) => inView(b, v) && b.y < p[1] - (center ? R * 6 : 0)).sort((a, b) =>
      center ? Math.abs(a.y - mid) - Math.abs(b.y - mid) : b.y - a.y
    )
    for (const b of vis) {
      for (const tx of [clamp(p[0], b.x + R * 2, b.x + b.w - R * 2), b.x + R * 3, b.x + b.w - R * 3, b.cx]) {
        const s0 = snap()
        const rise = p[1] - top(b)
        const h = Math.max(30, rise * 0.22 + 40)
        const dur = clamp(0.45 + Math.sqrt(Math.max(rise, 0) + h) / 38, 0.5, 1.2)
        const p1: P = [tx, top(b)]
        add(dur, (u) => [lerp(p[0], p1[0], u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2), lerp(p[1], p1[1], u) - 4 * h * u * (1 - u)], "boost")
        cur = b
        prev = A
        PX = tx
        hit(b, 0.8)
        if (clean(s0.n)) {
          say("vyskok", p[0], p[1])
          return true
        }
        restore(s0)
      }
    }
    return false
  }
  let pushCool = 0
  let lowFor = 0

  /* ---- úvod: běh přes nadpis (jen při načtení) ---- */
  {
    const W0 = words[0]
    const v = view()
    if (!W0) {
      introEnd = 0
    } else {
      const L = W0.letters
      const fs = W0.fs
      const visible = L[0].top < v.bot - R * 3 && L[0].top > v.top
      if (!visible || reduce) {
        words.forEach((w) => {
          w.letters.forEach((l) => (l.rise = -9))
          w.fillAt = -9
        })
        introEnd = 0
      } else {
        words.slice(1).forEach((w) => {
          w.letters.forEach((l) => (l.rise = -9))
          w.fillAt = -9
        })
        const tops: P[] = L.map((l) => [l.cx, l.top - R])
        let last = 0
        while (last < tops.length - 1 && !covered(tops[last + 1])) last++
        const dotFree = last === tops.length - 1 && !covered(W0.dot)
        tP = 0.35
        const p0: P = [tops[0][0] - fs * 0.5, v.top - R * 2]
        add(0.32, (u) => [lerp(p0[0], tops[0][0], u), lerp(p0[1], tops[0][1], u * u)], "drop")
        hit(null, 0.6)
        const legs: { a: P; b: P; t0: number; d: number; drop?: boolean }[] = [{ a: p0, b: tops[0], t0: 0.35, d: 0.32, drop: true }]
        let i = 0
        let big = false
        while (i < last) {
          const j = big && i + 2 <= last ? i + 2 : i + 1
          const h = j - i === 2 ? fs * 0.42 : fs * 0.12
          const d = j - i === 2 ? 0.3 : 0.16
          legs.push({ a: tops[i], b: tops[j], t0: tP, d })
          const a0 = tops[i]
          const a1 = tops[j]
          add(d, (u) => par(a0, a1, h, u), "air")
          hit(null, j - i === 2 ? 0.5 : 0.28)
          i = j
          big = !big
        }
        L.forEach((l, li) => {
          for (const g of legs) {
            const lo = Math.min(g.a[0], g.b[0])
            const hi = Math.max(g.a[0], g.b[0])
            if (g.drop ? Math.abs(g.b[0] - l.cx) < 1 : l.cx > lo + 1 && l.cx <= hi + 1) {
              l.rise = g.drop ? g.t0 + g.d - 0.14 : g.t0 + (g.d * (l.cx - g.a[0])) / (g.b[0] - g.a[0]) - 0.14
              break
            }
          }
          if (l.rise < 0) l.rise = tP + 0.05 + li * 0.04
        })
        cur = null
        if (dotFree) {
          const a = tops[last]
          const h = fs * 0.4
          const d = 0.42
          const t0 = tP
          add(d, (u) => par(a, W0.dot, h, io(u)), "air")
          precLine(a, W0.dot, h, t0, d, io)
          hit(null, 0.62)
          W0.fillAt = tP
          add(0.35, (u) => [W0.dot[0], W0.dot[1] + 2 * Math.sin(Math.PI * u)], "rest")
          say("dopad", W0.dot[0], W0.dot[1] - W0.Rd)
          if (!leaveFrom(W0.dot, W0.base)) segs.push({ t0: tP, dur: 0.01, pos: () => W0.dot, kind: "gone" })
        } else {
          W0.fillAt = tP + 0.3
          if (!leaveFrom(tops[last], L[last].top)) segs.push({ t0: tP, dur: 0.01, pos: () => tops[last], kind: "gone" })
        }
        introEnd = tP
      }
    }
  }

  /* ---- traceur ---- */
  const SWB = R * 0.33
  const TRACE_N = 22
  const traceG = el(gT, "g", { fill: "none", stroke: C.ball, "stroke-linecap": "round" })
  const traceSegs = Array.from({ length: TRACE_N }, () => el(traceG, "path"))
  const ghosts = [0, 1].map(() => el(gBall, "circle", { r: R, fill: "none", stroke: C.ball, "stroke-width": SWB * 0.75, opacity: 0 }))
  const ballG = el(gBall, "g")
  const ballImp = el(ballG, "g")
  const ballVel = el(ballImp, "g")
  el(ballVel, "circle", { r: R, fill: "none", stroke: C.ball, "stroke-width": SWB })
  if (reduce) gBall.setAttribute("visibility", "hidden")
  function kill(x: Ext) {
    if (!x.n) return
    ;(Array.isArray(x.n) ? x.n : [x.n]).forEach((n) => n.remove())
    x.n = null
  }
  function posAt(T: number): P {
    if (!segs.length) return [0, 0]
    if (T <= segs[0].t0) return segs[0].pos(0)
    for (const s of segs) if (T < s.t0 + s.dur) return s.pos(clamp((T - s.t0) / s.dur))
    return segs[segs.length - 1].pos(1)
  }
  function segAt(T: number) {
    for (const s of segs) if (T < s.t0 + s.dur) return s
    return segs[segs.length - 1]
  }
  let lastT = 0
  let offFor = 0
  function draw(T: number) {
    const v = view()
    const tm = performance.now() / 1000
    // každý dopad pošle vlnu přes mřížku pozadí
    contacts.forEach((c) => {
      if (!c._r && T >= c.t && T < c.t + 0.2) {
        c._r = 1
        const p = posAt(c.t)
        o.ripple(p[0], p[1] + R, Math.min(1.2, c.amp || 0.6))
      }
    })
    // nadpisy: písmena vyjedou (jen při načtení), tečka se vyplní při dopadu
    words.forEach((w) => {
      w.letters.forEach((l) => {
        const e = eOut(clamp((T - l.rise) / 0.18))
        set(l.rect, { y: (w.base + 4 - l.h * e).toFixed(1), height: (l.h * e).toFixed(1) })
      })
      set(w.dotFill, { r: (w.Rd * eOut(clamp((T - w.fillAt) / 0.16))).toFixed(2) })
    })
    // trasa
    const tail = segs.length ? segs[segs.length - 1] : null
    if (T >= introEnd && B.length) {
      if (!cur || (tail && tail.kind === "gone" && T > tail.t0)) {
        enter(Math.max(T, tP))
      } else {
        const pb = posAt(T)
        const sk = segAt(T).kind
        const busy = sk === "push" || sk === "boost"
        // okraje záběru postrkují: nad horní hranou spadne do záběru, pod dolní vyletí zpět
        if (!busy && T > pushCool) {
          if (pb[1] < v.top + R * 2.5) {
            if (interrupt(T, pushDown) || enter(T)) pushCool = T + 0.35
            else pushCool = T + 0.2
          } else if (pb[1] > v.bot - R * 3) {
            if (interrupt(T, (t) => boostUp(t)) || enter(T)) pushCool = T + 0.35
            else pushCool = T + 0.2
          }
        }
        // drží se středu: když se drží spodní třetiny, vyhodí se na blok výš
        const low = pb[1] > v.top + (v.bot - v.top) * 0.66
        lowFor = low && !busy ? lowFor + clamp(T - lastT, 0, 0.05) : Math.max(0, lowFor - clamp(T - lastT, 0, 0.05) * 2)
        if (lowFor > 2.5 && T > pushCool && sk === "run") {
          if (interrupt(T, (t) => boostUp(t, true))) {
            pushCool = T + 0.6
            lowFor = 0
          } else lowFor = 1.5
        }
        if (pb[1] < v.top - 140 || pb[1] > v.bot + 140) {
          offFor += clamp(T - lastT, 0, 0.05)
          if (offFor > 0.8) {
            offFor = 0
            exts.splice(0).forEach(kill)
            enter(T)
          }
        } else offFor = 0
        let guard = 0
        while (cur && tP < T + 0.6 && guard++ < 40) planOne()
      }
    }
    while (segs.length > 2 && segs[1].t0 + segs[1].dur < T - 1) segs.shift()
    for (let i = exts.length - 1; i >= 0; i--)
      if (exts[i].tEnd < T) {
        kill(exts[i])
        exts.splice(i, 1)
      }
    for (let i = contacts.length - 1; i >= 0; i--) if (contacts[i].t < T - 1.2) contacts.splice(i, 1)
    lastT = T
    // bloky povolí, kde se jich míček dotkne, a srovnají se
    B.forEach((bk) => {
      contacts.forEach((c) => {
        if (c.blk === bk && T >= c.t && !c._d) {
          c._d = 1
          bk.vy += 2.2 * k * c.amp
        }
      })
      bk.vy = (bk.vy - bk.dy * 0.18) * 0.62
      bk.dy += bk.vy
      bk.el.style.translate = Math.abs(bk.dy) < 0.01 ? "" : `0 ${bk.dy.toFixed(2)}px`
    })
    exts.forEach((x) => x.render(T, tm))
    // názvy triků (Anton, jako počítadlo)
    for (let i = labels.length - 1; i >= 0; i--) {
      const L = labels[i]
      const a = T - L.t
      if (a > 2.4) {
        if (L.n) L.n.remove()
        labels.splice(i, 1)
        continue
      }
      if (a < 0) continue
      if (!L.n) {
        L.n = el(gL, "text", { class: o.cls.lbl, "text-anchor": "middle" })
        L.n.textContent = L.text
      }
      set(L.n, {
        x: L.x.toFixed(1),
        y: (L.y - 22 * K - a * 6).toFixed(1),
        opacity: (0.45 * Math.min(1, a / 0.3) * (1 - seg(a, 1.3, 2.4))).toFixed(3),
      })
    }
    // traceur
    if (!segs.length || T < segs[0].t0 || segAt(T).kind === "gone") {
      ballG.setAttribute("visibility", "hidden")
      traceSegs.forEach((t2) => set(t2, { d: "M0,0" }))
      ghosts.forEach((g) => set(g, { opacity: 0 }))
      return
    }
    ballG.setAttribute("visibility", "visible")
    const p = posAt(T)
    const sg = segAt(T)
    const onBlk = sg.kind === "run" ? B.find((b) => Math.abs(b.y - R - p[1]) < 1 && p[0] >= b.x - 2 && p[0] <= b.x + b.w + 2) : null
    const px = p[0]
    const py = p[1] + (onBlk ? onBlk.dy : 0)
    const q0 = posAt(T - 0.01)
    const q1 = posAt(T + 0.01)
    const vx = (q1[0] - q0[0]) / 0.02
    const vy = (q1[1] - q0[1]) / 0.02
    const speed = Math.hypot(vx, vy)
    const air = sg.kind === "air" || sg.kind === "drop" || sg.kind === "push" || sg.kind === "boost"
    const stretch = clamp(speed / 900) * (air ? 0.4 : 0.22) * 0.6
    const vAng = speed > 1 ? Math.atan2(vy, vx) * 57.3 : 0
    let imp = { a: 0, n: 90 }
    contacts.forEach((c) => {
      const vv = 0.34 * c.amp * springF(T - c.t)
      if (Math.abs(vv) > Math.abs(imp.a)) imp = { a: vv, n: c.n }
    })
    let pre = 0
    for (let i = 1; i < segs.length; i++) {
      const s2 = segs[i]
      if ((s2.kind === "air" || s2.kind === "drop") && (segs[i - 1].kind === "run" || segs[i - 1].kind === "ride"))
        pre += bump(seg(T, s2.t0 - 0.1, s2.t0 + 0.03)) * 0.24
    }
    const sqc = clamp(imp.a + pre, -0.35, 0.5)
    set(ballG, { transform: `translate(${px.toFixed(2)} ${py.toFixed(2)})` })
    set(ballImp, {
      transform: `rotate(${imp.n}) translate(${(R * sqc).toFixed(2)} 0) scale(${(1 - sqc).toFixed(3)} ${(1 + sqc * 0.75).toFixed(3)}) rotate(${-imp.n})`,
    })
    set(ballVel, { transform: `rotate(${vAng.toFixed(1)}) scale(${(1 + stretch).toFixed(3)} ${(1 - stretch * 0.55).toFixed(3)})` })
    const span = 0.5
    const t0 = segs[0].t0
    for (let i = 0; i < TRACE_N; i++) {
      const ta = T - (span * (i + 1)) / TRACE_N
      const tb = T - (span * i) / TRACE_N
      const a2 = posAt(ta)
      const b2 = posAt(tb)
      const f = 1 - i / TRACE_N
      if (ta < t0 || Math.hypot(b2[0] - a2[0], b2[1] - a2[1]) < 0.35 || Math.hypot(p[0] - b2[0], p[1] - b2[1]) < R * 0.9) {
        set(traceSegs[i], { d: "M0,0", opacity: 0 })
        continue
      }
      set(traceSegs[i], {
        d: `M${a2[0].toFixed(2)},${a2[1].toFixed(2)} L${b2[0].toFixed(2)},${b2[1].toFixed(2)}`,
        "stroke-width": (((0.6 + 4.4 * f * f) * R) / 8).toFixed(2),
        opacity: (0.45 * f).toFixed(3),
      })
    }
    const fast = speed > SPEED * 1.25
    ghosts.forEach((g, i) => {
      const q = posAt(T - 0.03 * (i + 1))
      set(g, { cx: q[0], cy: q[1], opacity: fast ? (0.22 - i * 0.1).toFixed(2) : 0 })
    })
  }

  function destroy() {
    for (const s of [ov, wsvg]) s.innerHTML = ""
    B.forEach((b) => (b.el.style.translate = ""))
  }

  return { draw, destroy }
}
