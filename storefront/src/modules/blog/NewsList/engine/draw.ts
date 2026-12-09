/**
 * Kulisa výpisu aktualit — port `drawBg()` a `drawType()` z prototypu.
 *
 * - `drawBg`: hřiště v pozadí sekce — vlasové sloupce mřížky, čísla sloupců,
 *   popisky v rozích a bauhausové herní prvky přichycené k modulům mřížky
 *   (kameny, U-rampa, skluzavka, schody, kruh, hrazda), po kterých se
 *   pohupují obrysové míčky (SMIL `animateMotion`). Ve druhé sekci velké
 *   tónované logo.
 * - `drawType`: písmo přes celou stránku — obří obrysové AKTUALITY s pásem
 *   světla, běžící páska mezi linkami a svislé vlnící se AKTUALITY postavené
 *   do skutečné mezery mezi bloky.
 *
 * Kreslí se řetězcem do `innerHTML` (jako prototyp) — desítky prvků, které
 * React nemá důvod znát. Třídy animací přicházejí z CSS modulu.
 */

import { palette } from "@/styles/palette.generated"

export type Rect = [number, number, number, number]
export type Grid = { gut: number; cw: number; row: number; cols: number; H: number }

/** Třídy animací z `style.module.scss`. */
export type BgClasses = {
  bob: string
  step: string
  spin: string
  wave: string
  tick: string
}

const hex = (c: string) => {
  const n = parseInt(c.replace("#", ""), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
/** Neprůhledná směs dvou barev palety (`t` = podíl první). */
export const mix = (a: string, b: string, t: number) => {
  const A = hex(a)
  const B = hex(b)
  return `rgb(${A.map((v, i) => Math.round(v * t + B[i] * (1 - t))).join(" ")})`
}

/** Barvy kulisy a stroje (z palety — SCSS má tytéž jako `color-mix`). */
export const COLORS = {
  /** Šedé bloky (prototyp „Bloky: šedé"). */
  card: mix(palette.fomDarkInk, palette.fomDarkBg, 0.3),
  line: palette.fomAcid,
  ball: palette.fomBall,
  ink: palette.fomInk,
  tone: mix(palette.fomDarkInk, palette.fomDarkBg, 0.045),
  tone2: mix(palette.fomDarkInk, palette.fomDarkBg, 0.03),
}

/** Body loga (stejná geometrie jako značka v hlavičce). */
export const LP = (a: number, b: number): [number, number] => [34 + a * 94 + b * 94, 128 + a * 94 - b * 94]
export const MARK: [number, number][][] = [
  [
    [0, 0],
    [0, 1],
    [0.5, 0.5],
    [1, 1],
    [1, 0],
    [0, 0],
  ],
  [
    [1 / 3, 0],
    [1 / 3, 0.3],
  ],
  [
    [2 / 3, 0],
    [2 / 3, 1 / 3],
    [1, 1 / 3],
  ],
]

export function drawBg(
  svg: SVGSVGElement,
  opts: {
    W: number
    H: number
    si: number
    mobile: boolean
    pad: number
    k: number
    reduce: boolean
    labels: [string, string]
    footer: string
    cls: BgClasses
  }
): Grid {
  const { W, H, si, mobile, pad, k, reduce, cls } = opts
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`)
  svg.style.height = `${H}px`
  const ink = COLORS.line
  const TONE = COLORS.tone
  const TONE2 = COLORS.tone2
  const cols = mobile ? 4 : 12
  const gut = mobile ? 12 : pad
  const cw = (W - 2 * gut) / cols
  const row = cw
  let s = ""
  // redakční mřížka: vlasové linky sloupců
  s += `<g stroke="${ink}" stroke-opacity=".09" stroke-width="1">`
  for (let i = 0; i <= cols; i++) {
    const x = gut + i * cw
    s += `<path d="M${x.toFixed(1)} 0V${H}"/>`
  }
  s += "</g>"
  s += `<g font-family="Anton,Impact,sans-serif" font-size="${mobile ? 9 : 10}" letter-spacing="1.5" fill="${ink}" fill-opacity=".4">`
  if (!mobile)
    for (let i = 0; i < cols - 2; i++)
      s += `<text x="${(gut + i * cw + 5).toFixed(1)}" y="18">${String(i + 1).padStart(2, "0")}</text>`
  s += `<text x="${W - gut}" y="${mobile ? 14 : 18}" text-anchor="end">${esc(opts.labels[si] ?? "")}</text>`
  s += `<text x="${gut + 4}" y="${H - 12}">${esc(opts.footer)} · ${si === 0 ? "01" : "02"}</text></g>`

  // hřiště: herní prvky přichycené k modulům
  let rs = 5 + si * 29
  const r = () => {
    rs = (rs * 16807) % 2147483647
    return rs / 2147483647
  }
  const snapX = (i: number) => gut + i * cw
  const snapY = (j: number) => j * row
  const rowsN = Math.floor(H / row)
  const kinds = ["stones", "pipe", "slide", "stairs", "ring", "bar"]
  const n = mobile ? 4 : Math.max(5, Math.round(rowsN * 0.9))
  s += "<g>"
  if (rowsN > 2)
    for (let q = 0; q < n; q++) {
      const kind = kinds[q % kinds.length]
      const i = Math.floor(r() * (cols - 2))
      const j = 1 + Math.floor(r() * (rowsN - 2))
      const x = snapX(i)
      const y = snapY(j)
      const dep = (0.03 + r() * 0.06).toFixed(3)
      let g = ""
      const gr = cw * 0.11
      const GH = `fill="none" stroke="${ink}" stroke-opacity=".2" stroke-width="${Math.max(1.1, cw * 0.02)}"`
      const M_ = (p: string, d: number, extra = "") =>
        reduce ? "" : `<animateMotion dur="${d}s" repeatCount="indefinite" path="${p}" ${extra}/>`
      if (kind === "stones") {
        for (let a = 0; a < 3; a++)
          g += `<circle class="${cls.bob}" style="animation-delay:${(a * 0.32).toFixed(2)}s" cx="${x + cw * (a + 0.5)}" cy="${y + row * 0.5}" r="${cw * 0.32}" fill="${TONE}"/>`
        const hop = `M${x + cw * 0.5} ${y + row * 0.5 - cw * 0.32 - gr}Q${x + cw} ${y - row * 0.15} ${x + cw * 1.5} ${y + row * 0.5 - cw * 0.32 - gr}Q${x + cw * 2} ${y - row * 0.15} ${x + cw * 2.5} ${y + row * 0.5 - cw * 0.32 - gr}`
        g += `<circle r="${gr}" ${GH}>${M_(hop, 7, 'keyPoints="0;.5;.5;1;1" keyTimes="0;.35;.5;.85;1" calcMode="linear"')}</circle>`
      }
      if (kind === "pipe") {
        g = `<path d="M${x} ${y}A${cw} ${cw} 0 0 0 ${x + cw * 2} ${y}H${x + cw * 1.7}A${cw * 0.7} ${cw * 0.7} 0 0 1 ${x + cw * 0.3} ${y}Z" fill="${TONE2}"/>`
        const rr2 = cw * 0.7 - gr - 1
        g += `<circle r="${gr}" ${GH}>${M_(`M${x + cw - rr2} ${y}A${rr2} ${rr2} 0 0 0 ${x + cw + rr2} ${y}`, 8, 'keyPoints="0.3;0.7;0.3" keyTimes="0;.5;1" calcMode="spline" keySplines=".45 0 .55 1;.45 0 .55 1"')}</circle>`
      }
      if (kind === "slide") {
        g = `<path d="M${x} ${y + row}V${y}A${cw * 2} ${cw * 2} 0 0 0 ${x + cw * 2} ${y + row * 2}H${x + cw * 2}" fill="none" stroke="${TONE2}" stroke-width="${cw * 0.18}"/>`
        const o = cw * 0.09 + gr
        g += `<circle r="${gr}" ${GH}>${M_(`M${x + o} ${y}A${cw * 2 - o} ${cw * 2 - o} 0 0 0 ${x + cw * 2} ${y + row * 2 - o}H${x + cw * 2.6}`, 9, 'keyPoints="0;0;1;1" keyTimes="0;.3;.8;1" calcMode="spline" keySplines="0 0 1 1;.5 0 .9 .6;0 0 1 1"')}${reduce ? "" : `<animate attributeName="opacity" dur="9s" repeatCount="indefinite" values="0;1;1;0;0" keyTimes="0;.3;.75;.82;1"/>`}</circle>`
      }
      if (kind === "stairs") {
        for (let a = 0; a < 4; a++)
          g += `<rect class="${cls.step}" style="animation-delay:${(a * 0.28).toFixed(2)}s" x="${x + a * cw * 0.5}" y="${y + row * 1.5 - (a + 1) * row * 0.5 + (a === 3 ? row * 0.5 : 0)}" width="${cw * 0.5}" height="${(a + 1) * row * 0.5 - (a === 3 ? row * 0.5 : 0)}" fill="${TONE}"/>`
      }
      if (kind === "ring")
        g = `<circle class="${cls.spin}" cx="${x + cw}" cy="${y + row}" r="${cw * 0.8}" fill="none" stroke="${TONE2}" stroke-width="${cw * 0.22}" stroke-dasharray="${(cw * 0.8 * Math.PI * 0.42).toFixed(1)} ${(cw * 0.8 * Math.PI * 0.08).toFixed(1)}"/>`
      if (kind === "bar")
        g =
          `<rect x="${x}" y="${y + row * 0.42}" width="${cw * 3}" height="${row * 0.16}" fill="${TONE2}"/><rect x="${x + cw * 0.2}" y="${y + row * 0.58}" width="${cw * 0.12}" height="${row * 0.42}" fill="${TONE2}"/><rect x="${x + cw * 2.68}" y="${y + row * 0.58}" width="${cw * 0.12}" height="${row * 0.42}" fill="${TONE2}"/>` +
          `<circle r="${gr}" ${GH}>${M_(`M${x + gr} ${y + row * 0.42 - gr - 1}H${x + cw * 3 - gr}`, 11, 'keyPoints="0.3;0.7;0.3" keyTimes="0;.5;1" calcMode="spline" keySplines=".6 0 .4 1;.6 0 .4 1"')}</circle>`
      s += `<g data-depth="${dep}">${g}</g>`
    }
  s += "</g>"
  // značka, velká a tónovaná, za vším ve spodní sekci
  if (si === 1) {
    const G = mobile ? { cx: W / 2, cy: H * 0.55, s: W / 290 } : { cx: pad + 707 * k, cy: Math.min(1074 * k, H * 0.62), s: 8 * k }
    const P2 = (a: number, b: number) => {
      const [x, y] = LP(a, b)
      return [G.cx + (x - 128) * G.s, G.cy + (y - 128) * G.s]
    }
    s +=
      `<g data-depth=".02">` +
      MARK.map(
        (l) =>
          `<polyline points="${l.map((p) => P2(p[0], p[1]).map((v) => v.toFixed(1)).join(",")).join(" ")}" fill="none" stroke="${TONE}" stroke-width="${16 * G.s}" stroke-linecap="round" stroke-linejoin="round"/>`
      ).join("") +
      "</g>"
  }
  svg.innerHTML = s
  return { gut, cw, row, cols, H }
}

/**
 * Písmo přes stránku. Vrací skupiny, které se posouvají se scrollem
 * (`data-drift`, `data-y`).
 */
export function drawType(
  svg: SVGSVGElement,
  opts: {
    W: number
    H: number
    vh: number
    mobile: boolean
    k: number
    cards: Rect[]
    word: string
    reduce: boolean
    cls: BgClasses
  }
): SVGGElement[] {
  const { W, H, vh, mobile, k, cards, word, cls } = opts
  const ink = COLORS.line
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`)
  svg.style.height = `${H}px`
  let s = ""
  const free = (x0: number, x1: number, y0: number, y1: number) =>
    !cards.some((c) => c[0] < x1 && c[0] + c[2] > x0 && c[1] < y1 && c[1] + c[3] > y0)
  const F = "font-family:Anton,Impact,sans-serif"
  const end = H - vh * 0.9
  const W0 = esc(word)
  let i = 0
  for (let y = vh * 1.05; y < end; y += vh * 1.0, i++) {
    const kind = ["big", "vert", "small"][i % 3]
    if (kind === "big") {
      // obří obrys, který se posouvá se scrollem; šikmý pás ho vyplňuje
      const fs = (W / 4.7) * 1.18
      const id = `fom-tb${i}`
      s += `<g data-drift="${i % 2 ? -1 : 1}" data-y="${y}"><defs><clipPath id="${id}"><rect x="${-W}" y="${y - fs}" width="${W * 0.5}" height="${fs * 1.6}" transform="skewX(-35)">${opts.reduce ? "" : `<animate attributeName="x" from="${-W * 1.2}" to="${W * 1.6}" dur="9s" repeatCount="indefinite"/>`}</rect></clipPath></defs>`
      s += `<text x="${-W * 0.04}" y="${y + fs * 0.36}" style="${F};font-size:${fs}px" fill="none" stroke="${ink}" stroke-opacity=".3" stroke-width="1.6">${W0}</text>`
      s += `<text x="${-W * 0.04}" y="${y + fs * 0.36}" style="${F};font-size:${fs}px" fill="${ink}" fill-opacity=".16" clip-path="url(#${id})">${W0}</text></g>`
    }
    if (kind === "small") {
      // běžící páska mezi vlasovými linkami
      const fs = mobile ? 20 : Math.max(22, 30 * k)
      const unitTxt = `${W0}  ●  `
      const per = fs * unitTxt.length * 0.52
      let best = y
      let bf = -1
      for (let yy = y - vh * 0.45; yy < y + vh * 0.45; yy += 6) {
        let f = 0
        for (let x = 0; x < W; x += 20) if (free(x, x + 20, yy - fs, yy + fs * 0.5)) f++
        if (f > bf) {
          bf = f
          best = yy
        }
      }
      y = best
      s += `<g><path d="M0 ${y - fs * 0.95}H${W}M0 ${y + fs * 0.45}H${W}" stroke="${ink}" stroke-opacity=".18"/><g class="${cls.tick}" style="--per:${-per}px"><text x="0" y="${y}" style="${F};font-size:${fs}px;letter-spacing:.06em;white-space:pre" fill="${ink}" fill-opacity=".34">${unitTxt.repeat(Math.ceil((W * 2) / per) + 2)}</text></g></g>`
    }
    if (kind === "vert") {
      // nastojato ve skutečné mezeře mezi bloky, velikostí do ní
      let fs = 0
      let bx: number | null = null
      let by = y
      for (let f = mobile ? 90 : Math.max(100, 150 * k); f >= (mobile ? 34 : 44) && bx === null; f -= 6) {
        const len = f * 4.75
        const th = f * 0.82
        for (let yy = y - vh * 0.4; yy <= y + vh * 0.4 && bx === null; yy += 12)
          for (let x = 6; x < W - th - 6; x += 8) {
            if (free(x - 10, x + th + 10, yy - len * 0.5 - 10, yy + len * 0.5 + 10)) {
              bx = x
              by = yy
              fs = f
              break
            }
          }
      }
      if (bx === null) {
        fs = mobile ? 60 : 90
        bx = i % 2 ? W - fs * 0.82 - 4 : 4
      }
      const th = fs * 0.82
      y = by
      let tt = ""
      let acc = 0
      ;Array.from(word).forEach((ch, j) => {
        tt += `<text class="${cls.wave}" style="${F};font-size:${fs}px;animation-delay:${(j * 0.12).toFixed(2)}s" x="${acc.toFixed(1)}" y="0" fill="${ink}" fill-opacity=".1">${esc(ch)}</text>`
        acc += fs * (ch === "I" ? 0.27 : "AKUY".includes(ch) ? 0.56 : 0.52)
      })
      s += `<g transform="translate(${(bx + th * 0.86).toFixed(1)} ${(y + acc / 2).toFixed(1)}) rotate(-90)">${tt}</g>`
    }
  }
  svg.innerHTML = s
  return Array.from(svg.querySelectorAll<SVGGElement>("[data-drift]"))
}

export const esc = (v: string) =>
  String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string)
