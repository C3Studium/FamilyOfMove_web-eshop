/**
 * Světlo po mřížce — port `fxFrame()` z prototypu.
 *
 * Pevné plátno přes okno: v uzlech mřížky každé sekce malé křížky; přes ně
 * jde pod 45° pás světla (pásy přechodu) a každý dopad míčku pošle kruhovou
 * vlnu. Kreslí jen sekce v záběru.
 */

import { palette } from "@/styles/palette.generated"

import type { Grid } from "./draw"

export type Ripple = { x: number; y: number; t: number; a: number }

const ACID = (() => {
  const n = parseInt(palette.fomAcid.replace("#", ""), 16)
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`
})()

export function drawFx(
  cv: HTMLCanvasElement,
  g: CanvasRenderingContext2D,
  sections: { el: HTMLElement; grid: Grid | null }[],
  stage: HTMLElement,
  rip: Ripple[],
  tm: number,
  mobile: boolean
) {
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const W = cv.clientWidth
  const H = cv.clientHeight
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr)
    cv.height = Math.round(H * dpr)
  }
  g.setTransform(dpr, 0, 0, dpr, 0, 0)
  g.clearRect(0, 0, W, H)
  const pr = stage.getBoundingClientRect()
  for (let i = rip.length - 1; i >= 0; i--) if (tm - rip[i].t > 1.8) rip.splice(i, 1)
  const lam = mobile ? 520 : 900
  const per = 9
  for (const S of sections) {
    const G = S.grid
    if (!G) continue
    const r = S.el.getBoundingClientRect()
    if (r.bottom < 0 || r.top > H) continue
    const offY = r.top - pr.top
    const x0 = r.left
    for (let y = G.row; y < G.H; y += G.row) {
      const sy = r.top + y
      if (sy < -20 || sy > H + 20) continue
      for (let i = 0; i <= G.cols; i++) {
        const sx = x0 + G.gut + i * G.cw
        const px = sx - pr.left
        const py = offY + y
        // pás pod 45°: pásy přechodu jako světlo přes mřížku
        const d = (px + py) / Math.SQRT2
        const ph = Math.cos(2 * Math.PI * (d / lam - tm / per))
        const band = Math.pow(Math.max(0, ph), 10)
        let rp = 0
        for (const q of rip) {
          const age = tm - q.t
          const rad = age * (mobile ? 260 : 420)
          const dist = Math.hypot(px - q.x, py - q.y)
          const w = 1 - Math.min(1, Math.abs(dist - rad) / 48)
          if (w > 0) rp = Math.max(rp, w * q.a * (1 - age / 1.8))
        }
        const k2 = Math.min(1, band * 0.85 + rp)
        const sz = 3 + 5 * k2
        const a = 0.18 + 0.55 * k2
        g.strokeStyle = `rgba(${ACID},${(a * 0.8).toFixed(3)})`
        g.lineWidth = 1
        g.beginPath()
        g.moveTo(sx - sz, sy)
        g.lineTo(sx + sz, sy)
        if (k2 > 0.25) {
          g.moveTo(sx, sy - sz)
          g.lineTo(sx, sy + sz)
        }
        g.stroke()
        if (k2 > 0.7) {
          g.fillStyle = `rgba(${ACID},${(0.45 * k2).toFixed(3)})`
          g.fillRect(sx - 2, sy - 2, 4, 4)
        }
      }
    }
  }
}
