/**
 * Skákající míček (Proof, Team, Aktivity) — skoky hraje prohlížeč, ne JS.
 *
 * Dřív každý snímek skoku spočítal polohu v JS a zapsal `transform` (plus
 * přepis stopy v SVG). Teď se při odrazu jednou spočítají klíčové snímky
 * a skok běží jako animace (Web Animations — totéž, na čem stojí
 * hardwarově akcelerované animace framer-motion): na kompozitoru, bez práce
 * hlavního vlákna, plynule i při zahlceném JS.
 *
 * Míček má tři vrstvy (každá smí mít jedinou animaci `transform`, jinak ji
 * Chrome z kompozitoru stáhne):
 *   `.ball`            vodorovně — ease-in-out jako dřív
 *   `.ball > i`        svisle — parabola přesně: dva kusy kvadratiky
 *                      rozdělené ve vrcholu, každý jako cubic-bezier
 *   `.ball > i > i`    vzhled (kroužek), protažení v letu a placka při dopadu
 * Starý markup bez vnitřních vrstev si modul doplní sám.
 *
 * Stopa: celá dráha se nakreslí hned (přerušovaná čára jako dřív) a odkrývá
 * ji maska, jejíž `stroke-dashoffset` jde s míčkem — bez JS za běhu.
 */

export type Pt = { x: number; y: number }

export type JumpOpts = {
  dur: number
  /** Výška oblouku nad spojnicí (px) — volající ji už ořízl podle místa. */
  arc: number
  /** Protažení v letu: zúžení a prodloužení (0.12, 0.16 = 0,88 × 1,16). */
  stretch?: [number, number]
  /** SVG pro stopu (bez = bez stopy). */
  trail?: SVGSVGElement | null
  /** Průhlednost stopy a její zmizení po dopadu. */
  trailOpacity?: number
  trailFade?: { delay: number; duration: number }
}

export type Ball = {
  /** Postaví míček na místo (bez animace; zruší běžící skok). */
  place(p: Pt): void
  /** Skok z `a` do `b`; splní se po dopadu (zrušený skok se nesplní). */
  jump(a: Pt, b: Pt, o: JumpOpts): Promise<void>
  /** Placka při dopadu; `r` = poloměr míčku (spodek zůstane na zemi). */
  squash(r: number): void
  /** Zastaví všechno (úklid efektu). */
  stop(): void
}

const NS = "http://www.w3.org/2000/svg"
/* Kvadratika jako časová funkce (x(t) = t → kontrolní body v 1/3 a 2/3):
   y1 = f'(0)/3, y2 = 1 − f'(1)/3. */
const bez = (d0: number, d1: number) => `cubic-bezier(0.3333,${(d0 / 3).toFixed(4)},0.6667,${(1 - d1 / 3).toFixed(4)})`
/** Stoupání do vrcholu: f = 2u − u² (nulová rychlost na konci). */
const RISE = bez(2, 0)
/** Pád z vrcholu: f = u² (nulová rychlost na začátku). */
const FALL = bez(0, 2)
/** Vodorovně ease-in-out (dřív `p < .5 ? 2p² : …`). */
const EASE_X = "cubic-bezier(0.45,0,0.55,1)"
/** sin(pπ) po půlkách: nahoru ease-out-sine, dolů ease-in-sine. */
const SIN_UP = "cubic-bezier(0.61,1,0.88,1)"
const SIN_DOWN = "cubic-bezier(0.12,0,0.39,0)"

let seq = 0

const px = (n: number) => `${n.toFixed(1)}px`

function layers(el: HTMLElement): [HTMLElement, HTMLElement] {
  let my = el.firstElementChild as HTMLElement | null
  if (!my) {
    my = document.createElement("i")
    el.appendChild(my)
  }
  let skin = my.firstElementChild as HTMLElement | null
  if (!skin) {
    skin = document.createElement("i")
    my.appendChild(skin)
  }
  return [my, skin]
}

/** Svislá dráha y(p) = a + dy·p − 4·arc·p(1−p) jako klíčové snímky s přesnými časovými funkcemi. */
function yFrames(a: number, b: number, arc: number): Keyframe[] {
  const dy = b - a
  const at = (p: number) => a + dy * p - arc * 4 * p * (1 - p)
  const apex = arc > 0 ? (4 * arc - dy) / (8 * arc) : -1
  if (apex > 0.001 && apex < 0.999) {
    return [
      { transform: `translateY(${px(a)})`, offset: 0, easing: RISE },
      { transform: `translateY(${px(at(apex))})`, offset: apex, easing: FALL },
      { transform: `translateY(${px(b)})`, offset: 1 },
    ]
  }
  if (!dy) return [{ transform: `translateY(${px(a)})` }, { transform: `translateY(${px(b)})` }]
  // bez vrcholu uvnitř (strmý seskok): jedna kvadratika, normovaná na dy
  const k = (4 * arc) / dy
  return [
    { transform: `translateY(${px(a)})`, easing: bez(1 - k, 1 + k) },
    { transform: `translateY(${px(b)})` },
  ]
}

export function createBall(el: HTMLElement): Ball {
  const [my, skin] = layers(el)
  const running = new Set<Animation>()

  const play = (target: Element, frames: Keyframe[] | PropertyIndexedKeyframes, opts: KeyframeAnimationOptions) => {
    const an = target.animate(frames, opts)
    running.add(an)
    const drop = () => running.delete(an)
    an.addEventListener("finish", drop)
    an.addEventListener("cancel", drop)
    return an
  }

  const set = (p: Pt) => {
    el.style.transform = `translateX(${px(p.x)})`
    my.style.transform = `translateY(${px(p.y)})`
  }

  const cancelMove = () => {
    running.forEach((an) => {
      const t = an.effect && (an.effect as KeyframeEffect).target
      if (t === el || t === my || t === skin) an.cancel()
    })
  }

  const trailFor = (svg: SVGSVGElement, a: Pt, b: Pt, arc: number, o: JumpOpts) => {
    // body dráhy (jako dřív: bod po ≥ 6 px) a podíl délky v čase
    const N = 48
    const xe = (p: number) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2)
    const pts: Pt[] = []
    const len: number[] = [0]
    for (let i = 0; i <= N; i++) {
      const p = i / N
      const q = { x: a.x + (b.x - a.x) * xe(p), y: a.y + (b.y - a.y) * p - arc * 4 * p * (1 - p) }
      if (i) {
        const l = pts[pts.length - 1]
        len.push(len[len.length - 1] + Math.hypot(q.x - l.x, q.y - l.y))
      }
      pts.push(q)
    }
    const total = len[N] || 1
    let d = `M${a.x.toFixed(1)} ${a.y.toFixed(1)}`
    let last = pts[0]
    pts.forEach((q, i) => {
      if (i === N || Math.abs(q.x - last.x) + Math.abs(q.y - last.y) >= 6) {
        d += ` L${q.x.toFixed(1)} ${q.y.toFixed(1)}`
        last = q
      }
    })
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    pts.forEach((q) => {
      x0 = Math.min(x0, q.x)
      y0 = Math.min(y0, q.y)
      x1 = Math.max(x1, q.x)
      y1 = Math.max(y1, q.y)
    })

    const id = `fom-ball-trail-${++seq}`
    const g = document.createElementNS(NS, "g")
    const mask = document.createElementNS(NS, "mask")
    mask.id = id
    mask.setAttribute("maskUnits", "userSpaceOnUse")
    mask.setAttribute("x", String(Math.floor(x0 - 20)))
    mask.setAttribute("y", String(Math.floor(y0 - 20)))
    mask.setAttribute("width", String(Math.ceil(x1 - x0 + 40)))
    mask.setAttribute("height", String(Math.ceil(y1 - y0 + 40)))
    const reveal = document.createElementNS(NS, "path")
    reveal.setAttribute("d", d)
    reveal.setAttribute("pathLength", "1")
    // inline styl přebije `.trail path` z CSS (barva, přerušování)
    const rs = reveal.style
    rs.fill = "none"
    rs.stroke = "#fff"
    rs.strokeWidth = "10"
    rs.strokeLinecap = "butt"
    rs.strokeDasharray = "1 1"
    rs.strokeDashoffset = "1"
    mask.appendChild(reveal)
    const path = document.createElementNS(NS, "path")
    path.setAttribute("d", d)
    path.setAttribute("mask", `url(#${id})`)
    g.appendChild(mask)
    g.appendChild(path)
    g.style.opacity = String(o.trailOpacity ?? 0.5)
    svg.appendChild(g)

    // odkrytí podle uražené délky (16 úseků, lineárně — rozdíl od křivky < 1 px)
    const K = 16
    const frames: Keyframe[] = []
    for (let i = 0; i <= K; i++) {
      const j = Math.round((i / K) * N)
      frames.push({ strokeDashoffset: String(1 - len[j] / total), offset: i / K })
    }
    play(reveal, frames, { duration: o.dur, fill: "forwards" })
    const fade = o.trailFade ?? { delay: 300, duration: 1400 }
    const out = g.animate([{ opacity: o.trailOpacity ?? 0.5 }, { opacity: 0 }], {
      duration: fade.duration,
      delay: o.dur + fade.delay,
      fill: "forwards",
    })
    out.onfinish = () => g.remove()
    out.oncancel = () => g.remove()
  }

  return {
    place(p) {
      cancelMove()
      set(p)
    },

    jump(a, b, o) {
      cancelMove()
      set(a)
      return new Promise<void>((res) => {
        const base: KeyframeAnimationOptions = { duration: o.dur, fill: "forwards" }
        const ax = play(
          el,
          [{ transform: `translateX(${px(a.x)})` }, { transform: `translateX(${px(b.x)})` }],
          { ...base, easing: EASE_X }
        )
        play(my, yFrames(a.y, b.y, o.arc), base)
        const [nx, ny] = o.stretch ?? [0.12, 0.16]
        play(
          skin,
          [
            { transform: "scale(1,1)", easing: SIN_UP },
            { transform: `scale(${1 - nx},${1 + ny})`, offset: 0.5, easing: SIN_DOWN },
            { transform: "scale(1,1)" },
          ],
          base
        )
        if (o.trail) trailFor(o.trail, a, b, o.arc, o)
        ax.onfinish = () => {
          // konečná poloha do stylu, animace pryč (fill by jinak držel vrstvy)
          set(b)
          cancelMove()
          res()
        }
      })
    },

    squash(r) {
      const dy = 0.28 * r
      play(
        skin,
        [
          { transform: "translateY(0) scale(1,1)", easing: SIN_UP },
          { transform: `translateY(${dy.toFixed(2)}px) scale(1.3,0.72)`, offset: 0.5, easing: SIN_DOWN },
          { transform: "translateY(0) scale(1,1)" },
        ],
        { duration: 180 }
      )
    },

    stop() {
      running.forEach((an) => an.cancel())
      running.clear()
    },
  }
}
