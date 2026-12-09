/**
 * Hero fotka hraná jako záběr z kamery (port z prototypu).
 *
 * 24 fps, pomalý nájezd v každém záběru, třes z ruky, blikání, drobné glitche
 * a glitchové střihy mezi třemi výřezy (01 Lidi / 02 Místa / 03 Příležitosti).
 * Kreslí do canvasu nad fotkou; časový kód píše přímo do DOM (ne přes React,
 * 24× za sekundu by to byla zbytečná překreslení).
 *
 * Smyčka běží jen, když je hero vidět (`setRunning`) a karta je v popředí —
 * na společných hodinách (motion/ticker, pruh „film": 24 fps, slabý stroj 12).
 */

import { glitchPieces } from "@/motion/glitch-pieces"
import { tick as clock } from "@/motion/ticker"
import { alpha, palette } from "@/styles/palette.generated"

export type Film = {
  cutTo(i: number, instant?: boolean): void
  poke(): void
  setRunning(on: boolean): void
  resize(): void
  destroy(): void
}

type Opts = {
  photo: HTMLElement
  img: HTMLImageElement
  canvas: HTMLCanvasElement
  /** Element časového kódu (00:00:00:00). */
  tc: HTMLElement | null
  /** Střih na jiný záběr — popisek „Shot 0N". */
  onShot(i: number): void
  /** První snímek je nakreslený: fotku pod canvasem lze schovat. */
  onLive(): void
}

/* Výřezy ve zdrojových souřadnicích (střed x, y a zoom). */
const SHOTS = [
  { x: 0.86, y: 0.76, z: 1.42 },
  { x: 0.74, y: 0.92, z: 1.5 },
  { x: 0.56, y: 0.34, z: 1.08 },
]

/* Barvy výplní glitche. Šedá 50 % je operand režimu `saturation` (odbarví
   pod sebou), ne barva webu. */
const COL = [palette.fomAcid, palette.fomBall, palette.fomCard, palette.fomPaper2, palette.fomInk, palette.fomDarkBg]
const NEUTRAL_GREY = "#808080"

type Pt = [number, number]

export function createFilm({ photo, img, canvas, tc, onShot, onLive }: Opts): Film {
  const ctx = canvas.getContext("2d")
  const R = Math.random
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
  let W = 0
  let H = 0
  let shot = 2
  let t0 = performance.now()
  let cut: { t0: number; d: number; to: number; done?: boolean } | null = null
  let nextMicro = t0 + 1800
  let microEnd = 0
  let frames = 0
  let flk = 0
  let running = false
  let started = false
  let dead = false
  // kusy glitche = vyplněné cesty, bez ořezu a drahých režimů míchání (motion/glitch-pieces)
  const pieces = glitchPieces()

  function size() {
    const r = photo.getBoundingClientRect()
    W = canvas.width = Math.max(1, Math.round(r.width * dpr))
    H = canvas.height = Math.max(1, Math.round(r.height * dpr))
  }

  function base(t: number): boolean {
    if (!ctx) return false
    const iw = img.naturalWidth
    const ih = img.naturalHeight
    if (!iw) return false
    const S = SHOTS[shot]
    const age = (t - t0) / 1000
    const mob = W < H
    const z = (mob ? Math.max(1, S.z * 0.85) : S.z) * (1 + Math.min(age, 9) * 0.007)
    const k = Math.max(W / iw, H / ih) * z
    const sw = W / k
    const sh = H / k
    const dx = (Math.sin(t * 0.00041) * 0.6 + Math.sin(t * 0.00097 + 1.3) * 0.35 + Math.sin(t * 0.0031) * 0.05) * sw * 0.007
    const dy = (Math.sin(t * 0.00033 + 2) * 0.6 + Math.sin(t * 0.0012) * 0.35 + Math.sin(t * 0.0027 + 0.5) * 0.05) * sh * 0.007
    let sx = S.x * iw - sw / 2 + dx
    let sy = S.y * ih - sh / 2 + dy
    sx = Math.max(0, Math.min(iw - sw, sx))
    sy = Math.max(0, Math.min(ih - sh, sy))
    ctx.globalCompositeOperation = "source-over"
    ctx.globalAlpha = 1
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H)
    return true
  }

  /* Tvary glitche jsou polygony, ne obdélníky: střepy, třísky, zalomené pásy. */
  function poly(cx = R() * W, cy = R() * H): Pt[] {
    const t = R()
    const P: Pt[] = []
    if (t < 0.35) {
      // střep: 3–6 nepravidelných rohů
      const n = 3 + ((R() * 4) | 0)
      const r = Math.min(W, H) * (0.006 + R() * 0.03)
      const a0 = R() * 6.28
      for (let i = 0; i < n; i++) {
        const a = a0 + (i / n) * 6.28 + (R() - 0.5) * 0.9
        const rr = r * (0.35 + R() * 0.9)
        P.push([cx + Math.cos(a) * rr * (1.2 + R()), cy + Math.sin(a) * rr * 0.7])
      }
    } else if (t < 0.65) {
      // tříska: dlouhá, tenká, nakloněná, zužující se
      const L = W * (0.01 + R() * 0.06)
      const th = H * (0.002 + R() * 0.008)
      const a = (R() - 0.5) * 0.35
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      const k = 3 + ((R() * 4) | 0)
      const top: Pt[] = []
      const bot: Pt[] = []
      for (let i = 0; i <= k; i++) {
        const u = i / k - 0.5
        const w = th * (0.3 + R() * 0.9) * (1 - Math.abs(u) * 0.8)
        top.push([cx + u * L * ca + w * sa, cy + u * L * sa - w * ca])
        bot.unshift([cx + u * L * ca - w * sa, cy + u * L * sa + w * ca])
      }
      P.push(...top, ...bot)
    } else if (t < 0.85) {
      // zalomený pás: okraje jdou cikcak
      const h = H * (0.004 + R() * 0.014)
      const x0 = R() * W
      const x1 = x0 + W * (0.02 + R() * 0.08)
      const k = 4 + ((R() * 5) | 0)
      const top: Pt[] = []
      const bot: Pt[] = []
      for (let i = 0; i <= k; i++) {
        const x = x0 + ((x1 - x0) * i) / k
        top.push([x, cy - h / 2 + (R() - 0.5) * h * 0.9])
        bot.unshift([x, cy + h / 2 + (R() - 0.5) * h * 0.9])
      }
      P.push(...top, ...bot)
    } else {
      // tříska: ostrý trojúhelník
      const L = Math.min(W, H) * (0.01 + R() * 0.04)
      const a = R() * 6.28
      P.push(
        [cx, cy],
        [cx + Math.cos(a) * L, cy + Math.sin(a) * L],
        [cx + Math.cos(a + 0.25 + R() * 0.3) * L * (0.4 + R() * 0.5), cy + Math.sin(a + 0.25 + R() * 0.3) * L * (0.4 + R() * 0.5)]
      )
    }
    return P
  }

  function clipTo(P: Pt[]) {
    if (!ctx) return
    ctx.beginPath()
    ctx.moveTo(P[0][0], P[0][1])
    for (let i = 1; i < P.length; i++) ctx.lineTo(P[i][0], P[i][1])
    ctx.closePath()
  }

  function block(x: number, y: number): Pt[] {
    const w = W * (0.004 + R() * 0.034)
    const h = H * (0.003 + R() * 0.02)
    return [
      [x - w / 2, y - h / 2],
      [x + w / 2, y - h / 2],
      [x + w / 2, y + h / 2],
      [x - w / 2, y + h / 2],
    ]
  }

  /* Glitche chodí ve shlucích: osamělý kus nebo hrstka 24–48 kusů, mix
     obdélníků a střepů; každý kus se posune, vyplní, odbarví nebo roztřepí.
     Každý kus je jen vyplněná cesta (motion/glitch-pieces) — shluk stojí
     na grafice pár ms, ne stovky. */
  function glitch(k: number) {
    if (!ctx) return
    pieces.begin(ctx, canvas, NEUTRAL_GREY)
    const groups = 2 * (1 + Math.floor(k * 3 + R() * 1.4))
    for (let g = 0; g < groups; g++) {
      const count = [3, 4, 24, 32, 40, 48][(R() * 6) | 0]
      const cx = R() * W
      const cy = R() * H
      const sp = Math.min(W, H) * (0.05 + R() * 0.09) * (count > 20 ? 1 : 0.5)
      for (let i = 0; i < count; i++) {
        const x = cx + (R() - 0.5) * sp * 2.2
        const y = cy + (R() - 0.5) * sp
        const P = R() < 0.5 ? block(x, y) : poly(x, y)
        const e = R()
        ctx.save()
        clipTo(P)
        if (e < 0.42) {
          pieces.shift(ctx, (R() - 0.5) * W * 0.035 * (0.4 + k), (R() - 0.5) * H * 0.008)
        } else if (e < 0.84) {
          ctx.globalAlpha = 0.55 + R() * 0.4
          ctx.fillStyle = COL[(R() * COL.length) | 0]
          ctx.fill()
        } else if (e < 0.94) {
          pieces.tint(ctx)
        } else {
          // roztřepení: posunutá kopie přičtená (zesvětlí jako dřív `lighten`)
          ctx.globalCompositeOperation = "lighter"
          ctx.globalAlpha = 0.3
          pieces.shift(ctx, W * 0.01, 0)
        }
        ctx.restore()
      }
    }
  }

  const pad = (n: number) => String(n).padStart(2, "0")

  function tick(t: number) {
    if (dead || !running) return false
    if (!ctx) return
    frames++
    if (!W) size()
    if (!base(t)) return
    let k = 0
    if (cut) {
      const p = (t - cut.t0) / cut.d
      if (p >= 1) cut = null
      else {
        k = 0.55 + 0.45 * Math.sin(p * Math.PI)
        if (p > 0.4 && !cut.done) {
          cut.done = true
          shot = cut.to
          t0 = t
          base(t)
          onShot(shot)
        }
      }
    } else if (t > nextMicro) {
      nextMicro = t + 1400 + R() * 3600
      microEnd = t + 60 + R() * 140
    }
    if (t < microEnd) k = Math.max(k, 0.15 + R() * 0.3)
    if (k) glitch(k)
    // blikání + občas „upadlý" snímek
    ctx.globalCompositeOperation = "source-over"
    if (frames % 2 === 0) flk = R() * 0.016 // drží 2 snímky ≈ 12 fps, sotva znát
    ctx.fillStyle = alpha("fomDarkBg", flk)
    ctx.fillRect(0, 0, W, H)
    if (tc) {
      const f = frames % 24
      const sTot = Math.floor(frames / 24)
      tc.textContent = `00:${pad(Math.floor(sTot / 60) % 60)}:${pad(sTot % 60)}:${pad(f)}`
    }
    if (!started) {
      started = true
      onLive()
    }
  }

  const loop = clock(tick, { lane: "film", awake: false })

  return {
    cutTo(i, instant) {
      if (instant) {
        shot = i
        t0 = performance.now()
        onShot(i)
        return
      }
      if (i === shot && !cut) return
      cut = { t0: performance.now(), d: 340, to: i }
    },
    poke() {
      microEnd = performance.now() + 180
    },
    setRunning(on) {
      running = on
      if (on) {
        if (!W) size()
        loop.wake()
      } else loop.sleep()
    },
    resize() {
      size()
    },
    destroy() {
      dead = true
      loop.stop()
      pieces.release()
    },
  }
}
