/**
 * Pixelový glitch na dlaždicích rychlého vstupu (port z prototypu).
 *
 * Shluky čtvercových pixelů v různých tvarech (chůze / kapka / pruh / prach),
 * každý ve vlastní velikosti pixelu a barevném režimu:
 *   pix  — barva fotky pod pixelem
 *   duo  — duotón inkoust → žlutá
 *   grey — jas fotky
 *   bw   — tvrdá černá / papír podle jasu
 *   hot  — kyselá a teplá žlutá
 *
 * Čistý canvas, bez Reactu. Vlastní rAF běží jen, dokud žije nějaký shluk.
 */

import { tick as clock } from "@/motion/ticker"
import { palette } from "@/styles/palette.generated"

export type GlitchMode = "pix" | "duo" | "grey" | "bw" | "hot"
type Sample = (x: number, y: number) => [number, number, number] | null
type Cluster = {
  c: number
  cells: [number, number][]
  mode: GlitchMode
  dx: number
  life: number
  alpha?: number
}

const R = Math.random
const sgn = () => (R() < 0.5 ? -1 : 1)

function shape(cols: number, rows: number): [number, number][] {
  const set: Record<number, true> = {}
  const add = (x: number, y: number) => {
    if (x >= 0 && y >= 0 && x < cols && y < rows) set[y * cols + x] = true
  }
  let x = Math.floor(R() * cols)
  let y = Math.floor(R() * rows)
  const t = R()
  if (t < 0.28) {
    // chůze
    let dx = sgn()
    let dy = 0
    const n = 14 + R() * 70
    for (let i = 0; i < n; i++) {
      add(x, y)
      if (R() < 0.3) add(x + (dy ? 1 : 0), y + (dx ? 1 : 0))
      if (R() < 0.16) {
        if (dy) {
          dy = 0
          dx = sgn()
        } else {
          dx = 0
          dy = sgn()
        }
      }
      x += dx
      y += dy
    }
  } else if (t < 0.52) {
    // kapka
    const r = 1.5 + R() * 4.5
    for (let j = -Math.ceil(r); j <= r; j++)
      for (let i = -Math.ceil(r * 1.7); i <= r * 1.7; i++) {
        const d = Math.hypot(i / 1.7, j) / r
        if (d < 0.5 + R() * 0.55) add(x + i, y + j)
      }
  } else if (t < 0.8) {
    // pruh
    const len = 6 + R() * 38
    let yy = y
    for (let i = 0; i < len; i++) {
      add(x + i, yy)
      if (R() < 0.3) add(x + i, yy + 1)
      if (R() < 0.07) yy += sgn()
      if (R() < 0.05) i += 2
    }
  } else {
    // prach
    const n = 8 + R() * 30
    const sp = 3 + R() * 9
    for (let i = 0; i < n; i++)
      add(x + Math.round((R() - 0.5) * sp * 2.4), y + Math.round((R() - 0.5) * sp))
  }
  return Object.keys(set).map((k) => {
    const v = +k
    return [v % cols, (v / cols) | 0] as [number, number]
  })
}

function paintCells(ctx: CanvasRenderingContext2D, cl: Cluster, sample: Sample) {
  const c = cl.c
  ctx.globalAlpha = cl.alpha ?? 1
  for (let n = 0; n < cl.cells.length; n++) {
    const x = cl.cells[n][0]
    const y = cl.cells[n][1]
    if (cl.mode === "hot") {
      ctx.fillStyle = (x * 7 + y * 3) % 5 ? palette.fomAcid : palette.fomBall
    } else if (cl.mode === "bw") {
      const s = sample((x + cl.dx + 0.5) * c, (y + 0.5) * c)
      if (!s) continue
      ctx.fillStyle = s[0] * 0.3 + s[1] * 0.59 + s[2] * 0.11 > 118 ? palette.fomPaper2 : palette.fomInk
    } else {
      const s = sample((x + cl.dx + 0.5) * c, (y + 0.5) * c)
      if (!s) continue
      const l = s[0] * 0.3 + s[1] * 0.59 + s[2] * 0.11
      ctx.fillStyle =
        cl.mode === "grey"
          ? `rgb(${l | 0},${l | 0},${l | 0})`
          : cl.mode === "duo"
            ? `rgb(${(17 + (l / 255) * 236) | 0},${(17 + (l / 255) * 225) | 0},${(17 - (l / 255) * 15) | 0})`
            : `rgb(${s[0]},${s[1]},${s[2]})`
    }
    ctx.fillRect(x * c, y * c, c, c)
  }
  ctx.globalAlpha = 1
}

export type Glitch = {
  spawn(n: number, life?: [number, number]): void
  burst(n?: number): void
  destroy(): void
}

const DEFAULT_MODES: GlitchMode[] = ["pix", "pix", "pix", "duo", "duo", "grey", "hot"]

export function makeGlitch(
  cv: HTMLCanvasElement,
  {
    dpr,
    sample,
    sizes = [3, 4, 6, 8, 10],
    modes = DEFAULT_MODES,
  }: { dpr: number; sample: Sample; sizes?: number[]; modes?: GlitchMode[] }
): Glitch {
  const ctx = cv.getContext("2d")
  let live: Cluster[] = []
  const timers: number[] = []
  const clear = () => ctx?.clearRect(0, 0, cv.width, cv.height)

  /* Pruh „glitch" společných hodin (motion/ticker): 24 fps, mimo silný stroj 12. */
  const loop = clock(() => {
    if (!ctx) return false
    clear()
    live = live.filter((cl) => cl.life-- > 0)
    live.forEach((cl) => {
      if (R() < 0.82) paintCells(ctx, cl, sample)
    })
    if (live.length) return true
    clear()
    return false
  }, { lane: "glitch", awake: false })

  function spawn(n: number, life: [number, number] = [3, 8]) {
    if (!ctx || !cv.width || !cv.height) return
    for (let i = 0; i < n; i++) {
      const c = Math.max(1, Math.round(sizes[(R() * sizes.length) | 0] * dpr))
      const cols = Math.ceil(cv.width / c)
      const rows = Math.ceil(cv.height / c)
      live.push({
        c,
        cells: shape(cols, rows),
        mode: modes[(R() * modes.length) | 0],
        dx: R() < 0.5 ? 0 : sgn() * (1 + ((R() * 6) | 0)),
        life: life[0] + ((R() * (life[1] - life[0])) | 0),
      })
    }
    loop.wake()
  }

  return {
    spawn,
    burst(n = 8) {
      spawn(n, [4, 10])
      timers.push(window.setTimeout(() => spawn(Math.ceil(n / 2), [3, 7]), 140))
      timers.push(window.setTimeout(() => spawn(Math.ceil(n / 3), [2, 5]), 300))
    },
    destroy() {
      loop.stop()
      timers.forEach((id) => clearTimeout(id))
      live = []
      clear()
    },
  }
}

/**
 * Malý RGB buffer obrázku vykresleného jako `object-fit: cover` do boxu W×H.
 * `px`/`py` = object-position (0–1). Vrací null, když obrázek nejde přečíst
 * (ještě se nenačetl, nebo by canvas „zašpinil" cizí původ).
 */
export function coverSampler(
  img: HTMLImageElement,
  W: number,
  H: number,
  px: number,
  py: number,
  step: number
): Sample | null {
  const iw = img.naturalWidth
  const ih = img.naturalHeight
  if (!iw || !ih) return null
  const sw = Math.max(1, Math.ceil(W / step))
  const sh = Math.max(1, Math.ceil(H / step))
  const b = document.createElement("canvas")
  b.width = sw
  b.height = sh
  const x = b.getContext("2d", { willReadFrequently: true })
  if (!x) return null
  const k = Math.max(sw / iw, sh / ih)
  let d: Uint8ClampedArray
  try {
    x.drawImage(img, (sw - iw * k) * px, (sh - ih * k) * py, iw * k, ih * k)
    d = x.getImageData(0, 0, sw, sh).data
  } catch {
    return null
  }
  return (X, Y) => {
    const i = Math.min(sw - 1, Math.max(0, (X / step) | 0))
    const j = Math.min(sh - 1, Math.max(0, (Y / step) | 0))
    const o = (j * sw + i) * 4
    return [d[o], d[o + 1], d[o + 2]]
  }
}
