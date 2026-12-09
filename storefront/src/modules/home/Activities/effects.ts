/**
 * Aktivity — efekty z prototypu, bez Reactu: glitch na fotkách karet, tichý
 * podklad (sloupce + křížky s pomalým světlem), probliknutí slov a míček,
 * který skáče po horních hranách karet.
 *
 * Všechno bere elementy a vrací úklid. O tom, KDY se smí pustit (výkon,
 * omezení pohybu, viditelnost), rozhoduje sekce.
 */

import { createBall, type Pt } from "@/motion/ball"
import { sfx } from "@/motion/sound/engine"
import { tick as clock } from "@/motion/ticker"
import { palette } from "@/styles/palette.generated"

import { fxPool } from "../fxPool"

const rgb = (hex: string) => {
  const n = parseInt(hex.replace("#", ""), 16)
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`
}

const ACID = rgb(palette.fomAcid)
const INK = rgb(palette.fomInk)
/** Barvy střepů glitche: bílá (lístek), inkoust, kyselá žlutá. */
const GC = [palette.fomCard, palette.fomInk, palette.fomAcid]

type Cover = { sc: number; ox: number; oy: number }
function cover(img: HTMLImageElement, W: number, H: number): Cover {
  const sc = Math.max(W / img.naturalWidth, H / img.naturalHeight)
  return { sc, ox: (W - img.naturalWidth * sc) / 2, oy: (H - img.naturalHeight * sc) / 2 }
}

const pick = <T,>(list: T[]) => list[(Math.random() * list.length) | 0]

/** Glitch na fotce, dokud je nad kartou myš (prototyp `photoGlitch`). */
export function photoGlitch(cv: HTMLCanvasElement, img: HTMLImageElement | null): () => void {
  const ctx = cv.getContext("2d")
  if (!ctx) return () => {}
  let last = 0
  const t0 = performance.now()
  const W = (cv.width = cv.clientWidth)
  const H = (cv.height = cv.clientHeight)

  // pruh „glitch" společných hodin (motion/ticker) — žádná vlastní smyčka
  const frame = (now: number) => {
    const burst = now - t0 < 800
    const fps = burst ? 12 : 5
    if (now - last < 1000 / fps) return
    last = now
    ctx.clearRect(0, 0, W, H)
    if (!burst && Math.random() < 0.72) return

    if (img && img.naturalWidth) {
      const { sc, ox, oy } = cover(img, W, H)
      const n = burst ? 1 + ((Math.random() * 2) | 0) : Math.random() < 0.3 ? 1 : 0
      for (let k = 0; k < n; k++) {
        const y = Math.random() * H
        const h = 3 + Math.random() * (burst ? 20 : 8)
        const dx = (Math.random() - 0.5) * (burst ? 36 : 12)
        ctx.drawImage(img, 0, (y - oy) / sc, img.naturalWidth, h / sc, ox + dx, y, img.naturalWidth * sc, h)
        if (Math.random() < 0.4) {
          ctx.fillStyle = `rgba(${ACID},${burst ? 0.26 : 0.12})`
          ctx.fillRect(0, y, W, h)
        }
      }
    }

    const nc = burst ? 3 + ((Math.random() * 2) | 0) : 1
    const AL = burst ? 1 : 0.45
    for (let c = 0; c < nc; c++) {
      const cx = Math.random() * W
      const cy = Math.random() * H
      const n = pick([1, 4, 6, 8])
      const col = pick(GC)
      for (let e = 0; e < n; e++) {
        const x = cx + (Math.random() - 0.5) * 50
        const y = cy + (Math.random() - 0.5) * 34
        const t = Math.random()
        ctx.globalAlpha = (0.55 + Math.random() * 0.35) * AL
        ctx.fillStyle = Math.random() < 0.8 ? col : pick(GC)
        if (t < 0.5) {
          const z = 2 + Math.random() * 4
          ctx.fillRect(x | 0, y | 0, z, z)
        } else if (t < 0.8) {
          ctx.fillRect(x | 0, y | 0, 8 + Math.random() * 22, 3 + Math.random() * 8)
        } else {
          const r = 5 + Math.random() * 12
          const v = 3 + ((Math.random() * 3) | 0)
          ctx.beginPath()
          for (let q = 0; q < v; q++) {
            const a = (q / v) * 6.283 + Math.random()
            const rr = r * (0.5 + Math.random() * 0.6)
            if (q) ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr)
            else ctx.moveTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr)
          }
          ctx.fill()
        }
      }
      ctx.globalAlpha = 1
    }
  }

  const loop = clock(frame, { lane: "glitch" })
  return () => {
    loop.stop()
    ctx.clearRect(0, 0, W, H)
  }
}

/** Pár drobných záškubů na kartě, na které zrovna nikdo není (prototyp `microGlitch`). */
export function microGlitch(card: HTMLElement): () => void {
  const cv = card.querySelector("canvas")
  const img = card.querySelector("img")
  const ctx = cv?.getContext("2d")
  if (!cv || !ctx) return () => {}
  const W = (cv.width = cv.clientWidth)
  const H = (cv.height = cv.clientHeight)
  let f = 0
  let timer = 0
  const n = 3 + ((Math.random() * 2) | 0)

  const tick = () => {
    ctx.clearRect(0, 0, W, H)
    if (f++ >= n || card.matches(":hover")) return
    if (img && img.naturalWidth && Math.random() < 0.7) {
      const { sc, ox, oy } = cover(img, W, H)
      const y = Math.random() * H
      const h = 2 + Math.random() * 6
      const dx = (Math.random() - 0.5) * 14
      ctx.globalAlpha = 0.8
      ctx.drawImage(img, 0, (y - oy) / sc, img.naturalWidth, h / sc, ox + dx, y, img.naturalWidth * sc, h)
    }
    const cx = Math.random() * W
    const cy = Math.random() * H
    const k = pick([1, 3, 4])
    for (let e = 0; e < k; e++) {
      ctx.globalAlpha = 0.25 + Math.random() * 0.25
      ctx.fillStyle = pick(GC)
      const z = 2 + Math.random() * 3
      ctx.fillRect(cx + (Math.random() - 0.5) * 26, cy + (Math.random() - 0.5) * 16, z, z)
    }
    ctx.globalAlpha = 1
    timer = window.setTimeout(tick, 120 + Math.random() * 90)
  }
  tick()
  return () => {
    clearTimeout(timer)
    ctx.clearRect(0, 0, W, H)
  }
}

/**
 * Podklad: svislé sloupce + křížky, přes které jde pomalé světlo
 * (prototyp `fxFrame`). `bgX` = paralaxa podle posunu řady.
 */
export function drawFx(
  cv: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  grid: { cw: number; gut: number },
  bgX: number,
  tm: number
) {
  // Tenké čáry na papíře: víc než 1,5× hustota není vidět, jen se platí.
  const dpr = Math.min(1.5, window.devicePixelRatio || 1)
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr)
    cv.height = Math.round(H * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, W, H)
  const { cw, gut } = grid
  const off = ((bgX % cw) + cw) % cw

  ctx.strokeStyle = `rgba(${INK},.05)`
  ctx.lineWidth = 1
  ctx.beginPath()
  for (let x = gut + off - cw; x < W; x += cw) {
    ctx.moveTo(x, 0)
    ctx.lineTo(x, H)
  }
  ctx.stroke()

  // Křížky po skupinách podle průhlednosti (krok 0,01): jeden stroke na
  // skupinu místo jednoho na křížek — stovky volání → desítky.
  const groups = new Map<number, Path2D>()
  for (let y = cw * 0.5; y < H; y += cw * 0.5) {
    for (let x = gut + off - cw; x < W + cw; x += cw) {
      const d = (x - bgX + y) / Math.SQRT2
      const ph = Math.cos(2 * Math.PI * (d / 1100 - tm / 12))
      const k = Math.pow(Math.max(0, ph), 12) * 0.8
      const sz = 2.5 + 3 * k
      const key = Math.round((0.1 + 0.3 * k) * 100)
      let p = groups.get(key)
      if (!p) groups.set(key, (p = new Path2D()))
      p.moveTo(x - sz, y)
      p.lineTo(x + sz, y)
      if (k > 0.3) {
        p.moveTo(x, y - sz)
        p.lineTo(x, y + sz)
      }
    }
  }
  groups.forEach((p, key) => {
    ctx.strokeStyle = `rgba(${INK},${(key / 100).toFixed(2)})`
    ctx.stroke(p)
  })
}

/* ------------------------------------------------- míček nad kartami -- */

const TRICKS = ["precision", "kong", "lazy", "dash vault", "tic tac", "cat leap"]

type FlyEls = {
  pin: HTMLElement
  rail: HTMLElement
  track: HTMLElement
  fly: HTMLElement
  ball: HTMLElement
  ovl: SVGSVGElement
  trickClass: string
  puffClass: string
  /** Má teď míček stát? (mimo obraz, skrytá karta, myš nad kartou, tah). */
  paused: () => boolean
}

/**
 * Míček skáče po horních hranách viditelných karet a nechává za sebou
 * tečkovanou dráhu; občas pojmenuje trik (prototyp: blok „background ball").
 */
export function runFlyBall(els: FlyEls): () => void {
  const { pin, rail, track, fly, ball, ovl } = els
  const R = Math.random
  let alive = true
  const timers = new Set<number>()
  // Obláčky: pevná sada prvků, žádné vkládání při každém dopadu.
  const puffs = fxPool(fly, els.puffClass, 9)
  const sleep = (ms: number) =>
    new Promise<void>((res) => {
      const id = window.setTimeout(() => {
        timers.delete(id)
        res()
      }, ms)
      timers.add(id)
    })

  const cards = () => Array.from(track.querySelectorAll<HTMLElement>("[data-card]"))
  const vis = () => {
    const pr = pin.getBoundingClientRect()
    const lim = rail.getBoundingClientRect().right - 60
    return cards().filter((c) => {
      const r = c.getBoundingClientRect()
      return r.left > pr.left + 10 && r.right < lim
    })
  }
  const topOf = (c: HTMLElement, u: number) => {
    const pr = pin.getBoundingClientRect()
    const r = c.getBoundingClientRect()
    const x0 = r.left + r.width * 0.16
    const w = r.width * 0.84
    return { x: x0 + w * u - pr.left, y: r.top - pr.top + r.height * (0.04 * (1 - u)) - 8 }
  }
  type P = Pt
  // Skok hraje prohlížeč (motion/ball), ne JS v každém snímku.
  const bb = createBall(ball)
  const place = (p: P) => {
    bb.place(p)
    ball.style.opacity = "1"
  }

  const jump = (a: P, b: P, dur: number, arc: number) =>
    bb.jump(a, b, {
      dur,
      arc,
      stretch: [0.1, 0.14],
      trail: ovl,
      trailOpacity: 0.45,
      trailFade: { delay: 200, duration: 1300 },
    })

  ;(async () => {
    await sleep(1200)
    let c: HTMLElement | null = null
    let u = 0.5
    let p: P | null = null
    while (alive) {
      const V = vis()
      if (els.paused() || !V.length) {
        await sleep(400)
        if (c && V.includes(c)) {
          p = topOf(c, u)
          place(p)
        }
        continue
      }
      if (!c || !V.includes(c)) {
        c = V[0]
        u = 0.3
        place(topOf(c, u))
      }
      // jede s posouvající se řadou
      p = topOf(c, u)
      const same = R() < 0.25
      const n: HTMLElement = same ? c : V[(V.indexOf(c) + (R() < 0.5 ? 1 : -1) + V.length) % V.length]
      const nu = same ? Math.max(0.08, Math.min(0.92, u + (R() - 0.5) * 0.5)) : 0.12 + R() * 0.76
      const to = topOf(n, nu)
      const dist = Math.hypot(to.x - p.x, to.y - p.y)
      const arc = same ? 26 : Math.min(130, 40 + dist * 0.22)
      await jump(p, to, same ? 420 : Math.min(1100, 420 + dist * 0.6), arc)
      if (!alive) break
      sfx.hop(Math.min(1, arc / 130), (to.x / (fly.clientWidth || 1)) * 2 - 1)

      if (!same && R() < 0.5) {
        const t = document.createElement("span")
        t.className = els.trickClass
        t.textContent = TRICKS[(R() * TRICKS.length) | 0]
        t.style.left = `${to.x}px`
        t.style.top = `${to.y - 28}px`
        fly.appendChild(t)
        const id = window.setTimeout(() => {
          timers.delete(id)
          t.remove()
        }, 1400)
        timers.add(id)
      }
      for (let k = 0; k < 3; k++) {
        const f = puffs.take()
        f.style.left = `${to.x}px`
        f.style.top = `${to.y + 8}px`
        puffs.play(
          f,
          [
            { opacity: 0.5, transform: "scale(.6)" },
            { opacity: 0, transform: `translate(${(R() - 0.5) * 26}px,${-4 - R() * 12}px) scale(1.6)` },
          ],
          { duration: 600, easing: "ease-out" }
        )
      }
      c = n
      u = nu
      await sleep(same ? 200 + R() * 300 : 500 + R() * 900)
    }
  })()

  return () => {
    alive = false
    timers.forEach((id) => clearTimeout(id))
    bb.stop()
    puffs.clear()
    while (ovl.firstChild) ovl.removeChild(ovl.firstChild)
    Array.from(fly.querySelectorAll(`.${CSS.escape(els.trickClass)}, .${CSS.escape(els.puffClass)}`)).forEach((el) => el.remove())
  }
}
