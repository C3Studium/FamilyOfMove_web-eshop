/*
 * Filmový slider výzvy e-shopu — port enginu z prototypu (01-hlavni-stranka,
 * blok `eshop`, `FILM`). Bez Reactu: komponenta ho vytvoří v efektu a zruší
 * při odpojení.
 *
 * Jeden snímek = rozmazané místo → ostrý záběr → obří ESHOP → vyříznutá
 * postava (nebo výrobek) PŘED slovem. Záběry se střídají střihem s glitchem
 * (shluky polygonů a bloků), mezi nimi 24 fps drift, ~12 fps blikání, občas
 * drobný glitch. Najetí na CTA: slovo se zalije žlutou, postava dostane žlutý
 * obrys, krátký burst.
 *
 * `live = false` (slabší stroj, omezený pohyb): žádná smyčka — kreslí se jen
 * jednotlivé snímky (načtení, změna velikosti, střih, najetí na CTA), střih
 * je okamžitý a bez glitche.
 */
import { cancelFrame, frame as fmFrame } from "framer-motion"

import { glitchPieces } from "@/motion/glitch-pieces"
import { tick as clock } from "@/motion/ticker"
import { getTier } from "@/motion/tier"
import { alpha, palette } from "@/styles/palette.generated"

export type FilmSlide = {
  kind: "person" | "product"
  bg: string
  cut: string
  cx: number
  pt: [number, number]
}

export type FilmLayout = {
  stack: boolean
  /** Levý okraj slova ESHOP, CSS px od levého okraje plátna. */
  wordX: number
  /** Velikost písma slova, CSS px. */
  fs: number
  W: number
  H: number
}

export type FilmOptions = {
  canvas: HTMLCanvasElement
  slides: FilmSlide[]
  /** Skládané rozvržení (telefon / tablet na výšku): slovo přes celou šířku, záběr na střed. */
  isStack: () => boolean
  timecode?: HTMLElement | null
  onSwap: (index: number) => void
  onLayout: (layout: FilmLayout) => void
  /** Záběry, jejichž fotka se nenačetla (indexy) — jinak by zůstalo prázdné plátno. */
  onBroken?: (indices: number[]) => void
}

export type Film = {
  setLive(live: boolean): void
  setVisible(visible: boolean): void
  setHot(on: boolean): void
  /**
   * Hloubka (umělé 3D): ukazatel x/y −1…1 a poloha sekce v okně −1…1
   * (0 = střed). Vrstvy se posunou každá jinak — rozmazané pozadí málo,
   * slovo ESHOP víc (+ paralaxa scrollu), postava nejvíc.
   */
  setDepth(x: number, y: number, scroll: number): void
  /** Slovo ESHOP schovat (před vstupem sekce). */
  hideWord(): void
  /** Slovo ESHOP vyjede zespodu (po textu a fotce). */
  revealWord(delayMs: number): void
  go(index: number): boolean
  readonly cur: number
  /** Kam míří šipka od cenovky (CSS px v plátně), nebo null, dokud se nekreslilo. */
  point(): [number, number] | null
  resize(): void
  destroy(): void
}

type Rect = [number, number, number, number]

type SlideState = FilmSlide & {
  bgImg: HTMLImageElement
  cuImg: HTMLImageElement
  sharp: HTMLCanvasElement
  /** Výrobek bez průhlednosti → kreslí se jako fotka s okrajem. */
  print: boolean
  r?: Rect
}

const CUT_MS = 520

const GLITCH_COLORS = [
  palette.fomAcid,
  palette.fomBall,
  palette.white,
  palette.fomPaper2,
  palette.fomDarkBg,
  palette.fomInk,
]

const pad = (n: number) => String(n).padStart(2, "0")

export function createFilm(opts: FilmOptions): Film {
  const cv = opts.canvas
  const ctx = cv.getContext("2d")
  if (!ctx) {
    return {
      setLive() {}, setVisible() {}, setHot() {}, setDepth() {}, hideWord() {}, revealWord() {}, go: () => false, cur: 0,
      point: () => null, resize() {}, destroy() {},
    }
  }
  const hasFilter = typeof (ctx as { filter?: unknown }).filter === "string"
  // kusy glitche = vyplněné cesty, bez ořezu a drahých režimů míchání (motion/glitch-pieces)
  const pieces = glitchPieces()
  const R = Math.random
  // Zrno a glitch přes fotku: nad 1,5× hustotu není rozdíl vidět, jen se platí.
  const dpr = Math.min(1.5, window.devicePixelRatio || 1)

  let W = 0
  let H = 0
  /* Rozvržení se čte jen při změně velikosti — getComputedStyle v každém snímku by stál přepočet stylů. */
  let stack = true
  let destroyed = false
  let ready = false
  let live = false
  let visible = false
  let cur = 0
  let hot = false
  let hotT = 0
  let t0 = performance.now()
  let frames = 0
  let nextMicro = t0 + 1600
  let microEnd = 0
  let flk = 0
  /** Jeden snímek mimo smyčku (`still`); po zničení nic. */
  const drawStill = () => {
    if (!destroyed) frame(performance.now(), false)
  }
  let cut: { t0: number; d: number; to: number; done: boolean } | null = null
  /* hloubka: cíl (t*) a vyhlazená hodnota */
  const depth = { x: 0, y: 0, s: 0, tx: 0, ty: 0, ts: 0, at: 0 }
  /** null = slovo vidět; Infinity = schované; číslo = čas začátku výjezdu */
  let revealAt: number | null = null
  const REVEAL_MS = 800

  function stepDepth(t: number) {
    const dt = depth.at ? Math.min(0.1, (t - depth.at) / 1000) : 1
    depth.at = t
    const k = 1 - Math.exp(-dt / 0.14)
    depth.x += (depth.tx - depth.x) * k
    depth.y += (depth.ty - depth.y) * k
    depth.s += (depth.ts - depth.s) * k
    return Math.abs(depth.tx - depth.x) + Math.abs(depth.ty - depth.y) + Math.abs(depth.ts - depth.s) > 0.002
  }
  const wordK = (t: number) => (revealAt === null ? 1 : revealAt === Infinity ? 0 : Math.max(0, Math.min(1, (t - revealAt) / REVEAL_MS)))
  const shifted = (r: Rect, dx: number, dy: number): Rect => [r[0] + dx, r[1] + dy, r[2], r[3]]

  const word = document.createElement("canvas")
  const wctx = word.getContext("2d")!
  const hw = document.createElement("canvas")
  let wordX = 0

  const slides: SlideState[] = opts.slides.map((s) => {
    const bgImg = new Image()
    const cuImg = new Image()
    bgImg.decoding = "async"
    cuImg.decoding = "async"
    bgImg.src = s.bg
    cuImg.src = s.cut
    return { ...s, bgImg, cuImg, sharp: document.createElement("canvas"), print: false }
  })

  /* ── rozvržení ─────────────────────────────────────────────────────────── */

  /* ESHOP: co největší — od sloupce textu k pravému okraji, strop daný výškou. */
  function layoutWord() {
    word.width = W
    word.height = H
    if (!W) return
    stack = opts.isStack()
    const x0 = stack ? W * 0.04 : W * 0.3
    const x1 = W * 0.988
    wctx.font = "400 100px Anton, Impact, sans-serif"
    const w100 = wctx.measureText("ESHOP").width || 1
    let fs = (100 * (x1 - x0)) / w100
    fs = Math.min(fs, H * (stack ? 0.42 : 0.74))
    const X = x1 - (w100 * fs) / 100
    wctx.clearRect(0, 0, W, H)
    wctx.font = `400 ${fs}px Anton, Impact, sans-serif`
    wctx.textBaseline = "alphabetic"
    wctx.fillStyle = alpha("fomPaper", 0.84)
    wctx.fillText("ESHOP", X, H + fs * 0.06)
    wordX = X
    opts.onLayout({ stack, wordX: X / dpr, fs: fs / dpr, W: W / dpr, H: H / dpr })
  }

  function drift(t: number, w: number, h: number) {
    return [
      (Math.sin(t * 0.00041) * 0.6 + Math.sin(t * 0.00097 + 1.3) * 0.35) * w * 0.006,
      (Math.sin(t * 0.00033 + 2) * 0.6 + Math.sin(t * 0.0012) * 0.35) * h * 0.006,
    ]
  }

  function rectOf(S: SlideState, t: number): Rect {
    const age = (t - t0) / 1000
    const z = 1 + Math.min(age, 12) * 0.004
    if (S.kind === "product") {
      const iw = S.cuImg.naturalWidth || 1
      const ih = S.cuImg.naturalHeight || 1
      const boxH = H * (stack ? 0.6 : 0.7)
      const boxW = W * (stack ? 0.78 : 0.4)
      const s = Math.min(boxH / ih, boxW / iw) * (S.print ? 0.86 : 1)
      const w = iw * s
      const h = ih * s
      const cx = W * (stack ? 0.5 : S.cx)
      const [dx, dy] = drift(t, w, h)
      const bottom = H * (S.print ? 0.86 : 0.95)
      return [cx - (w * z) / 2 + dx, bottom - h * z + dy, w * z, h * z]
    }
    const iw = S.bgImg.naturalWidth
    const ih = S.bgImg.naturalHeight
    const h = H * (stack ? 1.02 : 1.04)
    const w = (h * iw) / ih
    const cx = W * (stack ? 0.5 : S.cx)
    const [dx, dy] = drift(t, w, h)
    return [cx - (w * z) / 2 + dx, H - h * z + h * 0.03 + dy, w * z, h * z]
  }

  /* Ostrý záběr s měkce odříznutými boky (jen u postav). */
  function prep(S: SlideState) {
    if (S.kind !== "person" || !S.bgImg.naturalWidth || !W) return
    const iw = S.bgImg.naturalWidth
    const ih = S.bgImg.naturalHeight
    const h = Math.round(H * (stack ? 1.02 : 1.04))
    const w = Math.round((h * iw) / ih)
    const c = S.sharp
    const x = c.getContext("2d")!
    c.width = w
    c.height = h
    x.clearRect(0, 0, w, h)
    x.drawImage(S.bgImg, 0, 0, w, h)
    x.globalCompositeOperation = "destination-in"
    const g = x.createLinearGradient(0, 0, w, 0)
    g.addColorStop(0, "rgb(0 0 0 / 0)")
    g.addColorStop(0.22, "rgb(0 0 0 / 1)")
    g.addColorStop(0.86, "rgb(0 0 0 / 1)")
    g.addColorStop(1, "rgb(0 0 0 / 0)")
    x.fillStyle = g
    x.fillRect(0, 0, w, h)
    x.globalCompositeOperation = "source-over"
  }

  /* Výrobek bez průhledných rohů = obyčejná fotka, ne výřez. */
  async function detectPrint(S: SlideState) {
    if (S.kind !== "product" || !S.cuImg.naturalWidth) return
    try {
      // Zmenšení mimo hlavní vlákno: přímé kreslení celé fotky do 24 × 24 ji
      // dekódovalo znovu v jednom kuse (zásek ~100 ms na slabém notebooku).
      const small = await createImageBitmap(S.cuImg, { resizeWidth: 24, resizeHeight: 24 }).catch(() => S.cuImg)
      const c = document.createElement("canvas")
      c.width = 24
      c.height = 24
      const x = c.getContext("2d", { willReadFrequently: true })!
      x.drawImage(small, 0, 0, 24, 24)
      const d = x.getImageData(0, 0, 24, 24).data
      const a = (px: number, py: number) => d[(py * 24 + px) * 4 + 3]
      S.print = [a(0, 0), a(23, 0), a(0, 23), a(23, 23)].every((v) => v > 200)
    } catch {
      S.print = true
    }
  }

  function size() {
    const r = cv.getBoundingClientRect()
    W = cv.width = Math.max(1, Math.round(r.width * dpr))
    H = cv.height = Math.max(1, Math.round(r.height * dpr))
    hw.width = W
    hw.height = H
    bgKey = ""
    layoutWord()
    slides.forEach(prep)
  }

  /* ── kreslení ──────────────────────────────────────────────────────────── */

  /* Rozmazaný podklad se nekreslí v každém snímku: blur přes celé plátno byl
     nejdražší krok filmu. Vykreslí se jednou (v poloviční velikosti — je rozmazaný)
     do mezipaměti s okrajem na posun hloubky a jen se posouvá. Znovu jen při
     změně slajdu, velikosti nebo výřezu o víc než 16 px. */
  const bgc = document.createElement("canvas")
  let bgKey = ""
  function backdrop(S: SlideState, r: Rect) {
    const iw = S.bgImg.naturalWidth
    const ih = S.bgImg.naturalHeight
    const m = Math.ceil(12 * dpr + H * 0.04)
    const q = 0.5
    const key = `${slides.indexOf(S)}|${W}x${H}|${Math.round(r[0] / 16)}|${Math.round(r[2] / 16)}`
    if (key !== bgKey) {
      bgKey = key
      bgc.width = Math.ceil((W + 2 * m) * q)
      bgc.height = Math.ceil((H + 2 * m) * q)
      const x = bgc.getContext("2d")!
      x.setTransform(1, 0, 0, 1, 0, 0)
      x.fillStyle = palette.fomDarkCard
      x.fillRect(0, 0, bgc.width, bgc.height)
      x.setTransform(q, 0, 0, q, q * m, q * m)
      if (hasFilter) x.filter = `blur(${(18 * dpr * q).toFixed(1)}px) brightness(.55) saturate(.85)`
      if (S.kind === "product") {
        /* Celé místo rozmazané jako podklad pod výrobkem. */
        const s = Math.max(W / iw, H / ih) * 1.12
        x.drawImage(S.bgImg, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s)
      } else {
        /* Rozmazané okraje fotky natažené do stran (jako v prototypu). */
        x.drawImage(S.bgImg, 0, 0, Math.max(2, iw * 0.04), ih, -W * 0.05, -H * 0.05, r[0] + W * 0.05 + r[2] * 0.25, H * 1.1)
        const rx = r[0] + r[2] * 0.75
        x.drawImage(S.bgImg, iw * 0.96, 0, iw * 0.04, ih, rx, -H * 0.05, W * 1.05 - rx, H * 1.1)
      }
      x.filter = "none"
      if (!hasFilter) {
        x.fillStyle = alpha("fomDarkBg", 0.5)
        x.fillRect(-m, -m, W + 2 * m, H + 2 * m)
      }
    }
    // nejvzdálenější vrstva: proti směru ukazatele, jen kousek
    ctx!.drawImage(bgc, -m - depth.x * 8 * dpr, -m - depth.y * 5 * dpr + depth.s * H * 0.03, W + 2 * m, H + 2 * m)
  }

  function drawCut(S: SlideState, r: Rect) {
    if (!S.print) {
      ctx!.drawImage(S.cuImg, r[0], r[1], r[2], r[3])
      return
    }
    /* Fotka výrobku jako přilepený snímek: papírový okraj, stín, mírné natočení. */
    const m = Math.min(r[2], r[3]) * 0.045
    ctx!.save()
    ctx!.translate(r[0] + r[2] / 2, r[1] + r[3] / 2)
    ctx!.rotate(-0.04)
    ctx!.shadowColor = "rgb(0 0 0 / 0.55)"
    ctx!.shadowBlur = 28 * dpr
    ctx!.shadowOffsetY = 12 * dpr
    ctx!.fillStyle = palette.fomCard
    ctx!.fillRect(-r[2] / 2 - m, -r[3] / 2 - m, r[2] + 2 * m, r[3] + 2 * m)
    ctx!.shadowColor = "transparent"
    ctx!.drawImage(S.cuImg, -r[2] / 2, -r[3] / 2, r[2], r[3])
    ctx!.restore()
  }

  function loaded(S: SlideState) {
    return !!S.bgImg.naturalWidth && !!S.cuImg.naturalWidth
  }

  function base(t: number, animated: boolean): boolean {
    const S = slides[cur]
    if (!loaded(S)) return false
    if (S.kind === "person" && S.sharp.width < 2) prep(S)
    const r0 = rectOf(S, t)
    /* vrstvy v hloubce: fotka místa → slovo → postava (nejblíž oku) */
    const photo = shifted(r0, depth.x * 10 * dpr, depth.y * 6 * dpr)
    const r = shifted(r0, depth.x * 34 * dpr, depth.y * 16 * dpr - depth.s * H * 0.035)
    const wk = wordK(t)
    const we = 1 - Math.pow(1 - wk, 4)
    const wdx = depth.x * 20 * dpr
    const wdy = depth.y * 10 * dpr + depth.s * H * 0.11 + (1 - we) * H * 0.55
    ctx!.globalCompositeOperation = "source-over"
    ctx!.globalAlpha = 1
    ctx!.fillStyle = palette.fomDarkCard
    ctx!.fillRect(0, 0, W, H)
    backdrop(S, r0)
    if (S.kind === "person") {
      if (hasFilter) ctx!.filter = "brightness(.9)"
      ctx!.drawImage(S.sharp, photo[0], photo[1], photo[2], photo[3])
      if (hasFilter) ctx!.filter = "none"
    }

    /* Slovo; při najetí na CTA se zleva zalije žlutou. */
    if (hot) {
      const p = animated ? Math.min(1, (t - hotT) / 700) : 1
      const h2 = hw.getContext("2d")!
      h2.globalCompositeOperation = "source-over"
      h2.clearRect(0, 0, W, H)
      h2.drawImage(word, 0, 0)
      h2.globalCompositeOperation = "source-atop"
      h2.fillStyle = palette.fomAcid
      h2.fillRect(wordX - 20, 0, (W - wordX + 40) * p, H)
      if (we > 0) {
        ctx!.globalAlpha = Math.min(1, we * 1.4)
        ctx!.drawImage(hw, wdx, wdy)
        ctx!.globalAlpha = 1
      }
    } else if (we > 0) {
      ctx!.globalAlpha = Math.min(1, we * 1.4)
      ctx!.drawImage(word, wdx, wdy)
      ctx!.globalAlpha = 1
    }

    /* Postava / výrobek před slovem; při najetí žlutý obrys a lehké povyskočení. */
    if (hot) {
      const e = animated ? Math.min(1, (t - hotT) / 350) : 1
      const o = (2.2 * dpr * e).toFixed(1)
      const lift = 1 + 0.018 * e
      const w2 = r[2] * lift
      const h2 = r[3] * lift
      const lifted: Rect = [r[0] - (w2 - r[2]) / 2, r[1] - (h2 - r[3]), w2, h2]
      const y = palette.fomAcid
      // čtyřnásobný drop-shadow jen na silném stroji — jinak výrobek jen povyskočí
      if (hasFilter && getTier() === "high")
        ctx!.filter = `drop-shadow(${o}px 0 0 ${y}) drop-shadow(-${o}px 0 0 ${y}) drop-shadow(0 ${o}px 0 ${y}) drop-shadow(0 -${o}px 0 ${y}) saturate(1.25)`
      drawCut(S, lifted)
      if (hasFilter) ctx!.filter = "none"
    } else drawCut(S, r)
    S.r = r
    return true
  }

  function poly(cx: number, cy: number): [number, number][] {
    const t = R()
    const P: [number, number][] = []
    if (t < 0.35) {
      const n = 3 + ((R() * 4) | 0)
      const r = Math.min(W, H) * (0.006 + R() * 0.03)
      const a0 = R() * 6.28
      for (let i = 0; i < n; i++) {
        const a = a0 + (i / n) * 6.28 + (R() - 0.5) * 0.9
        const rr = r * (0.35 + R() * 0.9)
        P.push([cx + Math.cos(a) * rr * (1.2 + R()), cy + Math.sin(a) * rr * 0.7])
      }
    } else if (t < 0.65) {
      const L = W * (0.01 + R() * 0.06)
      const th = H * (0.002 + R() * 0.008)
      const a = (R() - 0.5) * 0.35
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      const k = 3 + ((R() * 4) | 0)
      const top: [number, number][] = []
      const bot: [number, number][] = []
      for (let i = 0; i <= k; i++) {
        const u = i / k - 0.5
        const w = th * (0.3 + R() * 0.9) * (1 - Math.abs(u) * 0.8)
        top.push([cx + u * L * ca + w * sa, cy + u * L * sa - w * ca])
        bot.unshift([cx + u * L * ca - w * sa, cy + u * L * sa + w * ca])
      }
      P.push(...top, ...bot)
    } else if (t < 0.85) {
      const h = H * (0.004 + R() * 0.014)
      const x0 = cx - W * 0.03
      const x1 = x0 + W * (0.02 + R() * 0.08)
      const k = 4 + ((R() * 5) | 0)
      const top: [number, number][] = []
      const bot: [number, number][] = []
      for (let i = 0; i <= k; i++) {
        const x = x0 + ((x1 - x0) * i) / k
        top.push([x, cy - h / 2 + (R() - 0.5) * h * 0.9])
        bot.unshift([x, cy + h / 2 + (R() - 0.5) * h * 0.9])
      }
      P.push(...top, ...bot)
    } else {
      const L = Math.min(W, H) * (0.01 + R() * 0.04)
      const a = R() * 6.28
      P.push([cx, cy], [cx + Math.cos(a) * L, cy + Math.sin(a) * L], [cx + Math.cos(a + 0.4) * L * 0.6, cy + Math.sin(a + 0.4) * L * 0.6])
    }
    return P
  }

  const block = (x: number, y: number): [number, number][] => {
    const w = W * (0.004 + R() * 0.034)
    const h = H * (0.003 + R() * 0.02)
    return [[x - w / 2, y - h / 2], [x + w / 2, y - h / 2], [x + w / 2, y + h / 2], [x - w / 2, y + h / 2]]
  }

  const clipTo = (P: [number, number][]) => {
    ctx!.beginPath()
    ctx!.moveTo(P[0][0], P[0][1])
    for (let i = 1; i < P.length; i++) ctx!.lineTo(P[i][0], P[i][1])
    ctx!.closePath()
  }

  function glitch(k: number, focus: boolean) {
    pieces.begin(ctx!, cv, palette.olive15)
    const groups = 2 * (1 + Math.floor(k * 3 + R() * 1.4))
    for (let g = 0; g < groups; g++) {
      const count = [3, 4, 24, 32, 40, 48][(R() * 6) | 0]
      const cx = focus && R() < 0.6 ? W * (0.3 + R() * 0.7) : R() * W
      const cy = focus && R() < 0.6 ? H * (0.4 + R() * 0.6) : R() * H
      const sp = Math.min(W, H) * (0.05 + R() * 0.09) * (count > 20 ? 1 : 0.5)
      for (let i = 0; i < count; i++) {
        const x = cx + (R() - 0.5) * sp * 2.2
        const y = cy + (R() - 0.5) * sp
        const P = R() < 0.5 ? block(x, y) : poly(x, y)
        const e = R()
        ctx!.save()
        clipTo(P)
        if (e < 0.42) {
          pieces.shift(ctx!, (R() - 0.5) * W * 0.035 * (0.4 + k), (R() - 0.5) * H * 0.008)
        } else if (e < 0.84) {
          ctx!.globalAlpha = 0.55 + R() * 0.4
          ctx!.fillStyle = GLITCH_COLORS[(R() * GLITCH_COLORS.length) | 0]
          ctx!.fill()
        } else if (e < 0.94) {
          pieces.tint(ctx!)
        } else {
          // roztřepení: posunutá kopie přičtená (zesvětlí jako dřív `lighten`)
          ctx!.globalCompositeOperation = "lighter"
          ctx!.globalAlpha = 0.3
          pieces.shift(ctx!, W * 0.01, 0)
        }
        ctx!.restore()
      }
    }
  }

  function frame(t: number, animated: boolean, tickFilm = true) {
    if (!W) size()
    let k = 0
    if (cut) {
      const p = (t - cut.t0) / cut.d
      if (p > 0.42 && !cut.done) {
        cut.done = true
        cur = cut.to
        t0 = t
        opts.onSwap(cur)
      }
      if (p >= 1) cut = null
      else k = 0.6 + 0.4 * Math.sin(p * Math.PI)
    }
    if (!base(t, animated)) return
    if (!animated) return
    if (!tickFilm) {
      ctx!.fillStyle = alpha("fomDarkBg", flk)
      ctx!.fillRect(0, 0, W, H)
      return
    }
    if (!cut && t > nextMicro) {
      nextMicro = t + 1400 + R() * 3600
      microEnd = t + 60 + R() * 140
    }
    if (t < microEnd) k = Math.max(k, 0.15 + R() * 0.3)
    if (hot && t - hotT < 420) k = Math.max(k, 0.6)
    if (k) glitch(k, !!cut || hot)
    ctx!.globalCompositeOperation = "source-over"
    ctx!.globalAlpha = 1
    if (frames % 2 === 0) flk = R() * 0.016
    ctx!.fillStyle = alpha("fomDarkBg", flk)
    ctx!.fillRect(0, 0, W, H)
    const f = frames % 24
    const sec = Math.floor(frames / 24)
    if (opts.timecode) opts.timecode.textContent = `00:${pad(Math.floor(sec / 60) % 60)}:${pad(sec % 60)}:${pad(f)}`
  }

  /* ── smyčka ────────────────────────────────────────────────────────────── */

  /* Společné hodiny (motion/ticker): zrno a glitch filmu = pruh „film" (24 fps);
     hloubka (myš, scroll) a výjezd slova = pruh „smooth", jen dokud dojíždí. */
  const running = () => ready && live && visible && !document.hidden && !destroyed
  const filmLoop = clock(
    (t) => {
      if (!running()) return false
      frames++
      frame(t, true)
    },
    { lane: "film", awake: false }
  )
  const depthLoop = clock(
    (t) => {
      if (!running()) return false
      const moving = stepDepth(t) || (revealAt !== null && revealAt !== Infinity && t - revealAt < REVEAL_MS + 40)
      if (!moving) {
        depthAwake = false
        return false
      }
      frame(t, true, false)
    },
    { lane: "smooth", awake: false }
  )
  let depthAwake = false
  const wakeDepth = () => {
    if (!running()) return
    if (!depthAwake) {
      depthAwake = true
      depth.at = performance.now()
    }
    depthLoop.wake()
  }

  function sync() {
    if (running()) {
      filmLoop.wake()
      wakeDepth()
    } else {
      filmLoop.sleep()
      depthLoop.sleep()
      depthAwake = false
    }
  }

  /* Jeden snímek mimo smyčku. */
  function still() {
    if (!ready || destroyed || running()) return
    // jeden snímek ve fázi kreslení framer-motion (víc volání za snímek = jedno)
    cancelFrame(drawStill)
    fmFrame.render(drawStill)
  }

  const onVisibility = () => sync()
  document.addEventListener("visibilitychange", onVisibility)

  const ro = new ResizeObserver(() => {
    if (!ready) return
    size()
    still()
  })
  ro.observe(cv)

  const font = (spec: string) =>
    document.fonts ? document.fonts.load(spec).catch(() => []) : Promise.resolve([])

  Promise.all([
    ...slides.flatMap((S) => [S.bgImg.decode().catch(() => {}), S.cuImg.decode().catch(() => {})]),
    font('400 100px "Anton"'),
    font('400 40px "Permanent Marker"'),
  ]).then(async () => {
    if (destroyed || ready) return
    await Promise.all(slides.map(detectPrint))
    if (destroyed || ready) return
    ready = true
    const broken = slides.flatMap((S, i) => (loaded(S) ? [] : [i]))
    if (broken.length) opts.onBroken?.(broken)
    size()
    sync()
    still()
  })

  return {
    setLive(next) {
      if (live === next) return
      live = next
      if (!live && cut) {
        if (!cut.done) {
          cur = cut.to
          t0 = performance.now()
          opts.onSwap(cur)
        }
        cut = null
      }
      sync()
      still()
    },
    setVisible(next) {
      visible = next
      sync()
    },
    setDepth(x, y, scroll) {
      depth.tx = x
      depth.ty = y
      depth.ts = scroll
      wakeDepth()
      if (!running()) {
        depth.x = x
        depth.y = y
        depth.s = scroll
        still()
      }
    },
    hideWord() {
      if (revealAt === null) revealAt = Infinity
      still()
    },
    revealWord(delayMs) {
      if (revealAt !== Infinity) return
      revealAt = running() ? performance.now() + delayMs : null
      wakeDepth()
      still()
    },
    setHot(on) {
      if (on === hot) return
      hot = on
      if (on) hotT = performance.now()
      still()
    },
    go(index) {
      const n = slides.length
      const i = ((index % n) + n) % n
      if (i === cur || cut) return false
      if (running()) {
        cut = { t0: performance.now(), d: CUT_MS, to: i, done: false }
      } else {
        cur = i
        t0 = performance.now()
        opts.onSwap(i)
        still()
      }
      return true
    },
    get cur() {
      return cut ? cut.to : cur
    },
    point() {
      const S = slides[cur]
      if (!S?.r) return null
      return [(S.r[0] + S.r[2] * S.pt[0]) / dpr, (S.r[1] + S.r[3] * S.pt[1]) / dpr]
    },
    resize() {
      if (!ready) return
      size()
      still()
    },
    destroy() {
      destroyed = true
      pieces.release()
      filmLoop.stop()
      depthLoop.stop()
      cancelFrame(drawStill)
      ro.disconnect()
      document.removeEventListener("visibilitychange", onVisibility)
      slides.forEach((S) => {
        S.bgImg.removeAttribute("src")
        S.cuImg.removeAttribute("src")
      })
    },
  }
}
