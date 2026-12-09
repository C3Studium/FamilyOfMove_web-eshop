/**
 * Geometrie koláže „Čísla, zmínky a recenze" — přenesená 1:1 z prototypu
 * (01-hlavni-stranka, blok `proof`).
 *
 * Všechno je deterministické (vlastní seedovaný generátor, žádné
 * `Math.random`), takže roztrhané okraje spočítané na serveru sedí přesně na
 * ty z prohlížeče a hydratace se nerozejde. Funkce, které potřebují rozměry
 * (praskliny ve zdi, značky na ulici, praskliny ve zdech s čísly), dostanou
 * šířku a výšku zvenku a vrací hotový obsah `<svg>` jako řetězec.
 */

/** Seedovaný generátor (Park–Miller), stejný jako v prototypu. */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1
  return () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

/** Roztrhaný obdélník — `polygon()` pro `clip-path` (výstřižky, lístky, žlutý blok). */
export function tornAll(seed: number, amp: number, nx = 24, ny = 14): string {
  const r = rng(seed)
  const edge = (n: number, f: (t: number, a: string) => string) => {
    const out: string[] = []
    for (let k = 0; k <= n; k++) {
      const t = k / n
      const a = Math.max(
        0,
        amp * 0.5 + Math.sin(t * 9 + seed) * amp * 0.3 + (r() - 0.5) * amp + (r() < 0.08 ? r() * amp : 0)
      )
      out.push(f(t, a.toFixed(1)))
    }
    return out
  }
  return (
    "polygon(" +
    [
      ...edge(nx, (t, a) => `${(t * 100).toFixed(2)}% ${a}px`),
      ...edge(ny, (t, a) => `calc(100% - ${a}px) ${(t * 100).toFixed(2)}%`),
      ...edge(nx, (t, a) => `${(100 - t * 100).toFixed(2)}% calc(100% - ${a}px)`),
      ...edge(ny, (t, a) => `${a}px ${(100 - t * 100).toFixed(2)}%`),
    ].join(",") +
    ")"
  )
}

/** Okraj celého panelu: roztrhaný nahoře i dole. */
export const PANEL_EDGE = (() => {
  const r = rng(77)
  const N = 80
  const top: string[] = []
  const bot: string[] = []
  for (let i = 0; i <= N; i++) {
    const t = i / N
    const w = Math.sin(t * 5.2) * 6 + Math.sin(t * 17) * 2.5
    top.push(`${(t * 100).toFixed(2)}% ${(10 + w + (r() - 0.5) * 6 + (r() < 0.08 ? r() * 8 : 0)).toFixed(1)}px`)
    bot.unshift(
      `${(t * 100).toFixed(2)}% calc(100% - ${(10 - w * 0.8 + (r() - 0.5) * 6 + (r() < 0.08 ? r() * 8 : 0)).toFixed(1)}px)`
    )
  }
  return `polygon(${[...top, ...bot].join(",")})`
})()

/** Papír „Psali o nás": nahoře roztrhaný, vpravo dole utržený šikmo. */
export const PRESS_TORN = (() => {
  const r = rng(41)
  const P: string[] = []
  const j = (a: number) => ((r() - 0.5) * a + (r() < 0.1 ? (r() - 0.5) * a * 2 : 0)).toFixed(1)
  const E = (n: number, f: (t: number) => string) => {
    for (let k = 0; k <= n; k++) P.push(f(k / n))
  }
  E(34, (t) => `${(t * 100).toFixed(2)}% ${(4 + +j(8) + Math.sin(t * 7) * 3).toFixed(1)}px`)
  E(16, (t) => `calc(100% - ${(5 + +j(8)).toFixed(1)}px) ${(t * 84).toFixed(2)}%`)
  E(
    14,
    (t) =>
      `calc(${(100 - t * 9).toFixed(2)}% - ${(6 + +j(10)).toFixed(1)}px) calc(${(84 + t * 16).toFixed(2)}% - ${(t * 6 + +j(8)).toFixed(1)}px)`
  )
  E(30, (t) => `${(91 - t * 91).toFixed(2)}% calc(100% - ${(5 + +j(9) + Math.sin(t * 5) * 3).toFixed(1)}px)`)
  E(16, (t) => `${(4 + +j(8)).toFixed(1)}px ${(100 - t * 100).toFixed(2)}%`)
  return `polygon(${P.join(",")})`
})()

/** Žlutý blok pod papírem. */
export const YELLOW_TORN = tornAll(63, 10, 20, 14)

/** Výstřižek: tři střídající se okraje (index v pásu, včetně kopií). */
export const clipTorn = (i: number) => tornAll(17 + (i % 3) * 31, 5, 30, 26)

/** Lístky na zdi (bílé): P.S. a „Cíl na jaro"; „Přečti si" má vlastní. */
export const NOTE_TORN = {
  goal: tornAll(201, 4, 16, 10),
  ps: tornAll(219, 4, 16, 10),
  read: tornAll(233, 4, 16, 10),
}

/** Horní hrana zdi s číslem — jemně otlučená. */
export function wallTop(seed: number): string {
  const r = rng(seed)
  const p: string[] = []
  const N = 10
  for (let i = 0; i <= N; i++) {
    p.push(`${((i * 100) / N).toFixed(1)}% ${(r() < 0.25 ? r() * 7 : r() * 2.5).toFixed(1)}px`)
  }
  return `polygon(${p.join(",")},100% 100%,0 100%)`
}

/**
 * Pevné vlastnosti zdi `i`: šířka popisku a posun betonové textury.
 * Šířka popisku v em (8–14 em = 80–140 px u popisku 10 px): na větším
 * počítači popisek roste přes up() a zeď s ním, nic se neořízne.
 */
export function wallLook(i: number) {
  const r = rng(19 + i * 11)
  return {
    lw: `${(Math.round(80 + r() * 60) / 10).toFixed(1)}em`,
    bx: `${Math.round(r() * 360)}px`,
    by: `${Math.round(r() * 360)}px`,
    top: wallTop(5 + i * 7),
  }
}

/** Výška zdi: větší číslo = vyšší zeď, delší popisek o kousek víc. */
export function wallRise(value: number, label: string, maxRise: number): number {
  return Math.round(Math.min(maxRise, 8 + Math.log10(value + 1) * maxRise * 0.24 + label.length * 2.2))
}

/** Praskliny uvnitř jedné zdi. */
export function wallCracks(i: number, ww: number, hh: number): string {
  const rr = rng(70 + i * 5)
  let s = ""
  for (let k = 0; k < 2; k++) {
    let x = rr() * ww
    let y = rr() * hh * 0.4
    let d = `M${x.toFixed(0)} ${y.toFixed(0)}`
    for (let j = 0; j < 5; j++) {
      x += (rr() - 0.5) * 26
      y += 8 + rr() * 22
      d += ` L${x.toFixed(0)} ${y.toFixed(0)}`
    }
    s += `<path d="${d}"/>`
  }
  return s
}

/** Třídy z CSS modulu, které značky v SVG řetězcích nesou. */
export type DecorClasses = {
  cross: string
  crossYellow: string
  dash: string
  chalk: string
  spray: string
  stencil: string
  swipe: string
}

/** Vlasové praskliny, křížky a přerušované linky na tmavé zdi. */
export function cracks(W: number, H: number, c: DecorClasses): string {
  const r = rng(9)
  let s = ""
  for (let k = 0; k < 9; k++) {
    let x = r() * W
    let y = r() * H
    let d = `M${x.toFixed(0)} ${y.toFixed(0)}`
    const a = r() * 6.28
    for (let i = 0; i < 7; i++) {
      x += Math.cos(a + (r() - 0.5) * 1.4) * (14 + r() * 30)
      y += Math.sin(a + (r() - 0.5) * 1.4) * (14 + r() * 30)
      d += ` L${x.toFixed(0)} ${y.toFixed(0)}`
    }
    s += `<path d="${d}"/>`
  }
  s += `<path d="M${W * 0.38} 0 L${W * 0.4} ${H * 0.08} L${W * 0.37} ${H * 0.15}" style="opacity:.35"/>`
  const step = Math.max(110, W / 12)
  const cx = (x: number, y: number, k: number, yellow: boolean) =>
    `<path class="${c.cross}${yellow ? ` ${c.crossYellow}` : ""}" d="M${x - k} ${y}H${x + k}M${x} ${y - k}V${y + k}"/>`
  for (let y = step * 0.6; y < H; y += step * 0.8) {
    for (let x = 64 + step * 0.5; x < W; x += step) {
      if (r() < 0.55) s += cx(Math.round(x), Math.round(y), r() < 0.15 ? 6 : 3, r() < 0.06)
    }
  }
  s += `<path class="${c.dash}" d="M${(W * 0.63).toFixed(0)} 0V${H}"/><path class="${c.dash}" d="M0 ${(H * 0.58).toFixed(0)}H${W}"/>`
  return s
}

/** Nápisy na zdi — prořídlé (3. 12. 2026): jen datace a tah štětce. */
export function street(W: number, H: number, c: DecorClasses): string {
  let s = ""
  s += `<text class="${c.stencil}" x="${W - 40}" y="${H * 0.08}" text-anchor="end" font-size="15">01 / 2014 · PÍSEK</text>`
  s += `<path class="${c.swipe}" d="M${W * 0.06 + 64} ${H * 0.93} C ${W * 0.12} ${H * 0.9}, ${W * 0.2} ${H * 0.91}, ${W * 0.26} ${H * 0.89}"/>`
  return s
}

/** Korunka — stejná cesta u nadpisu, na žlutém bloku i na kartě recenze. */
export const CROWN_PATHS = {
  b: "M4 40 C 5 30, 7 16, 9 6 C 13 14, 18 22, 22 28 C 25 20, 29 10, 32 2 C 35 12, 39 22, 42 28 C 46 20, 51 12, 56 6 C 57 18, 58 30, 58 40 C 42 37, 22 38, 4 40",
  s: "M7 42 C 22 40, 40 40, 60 42",
}

/** Smyčka fixou kolem prvního čísla. */
export const LOOP_PATHS = {
  b: "M150 14 C 110 2, 40 4, 16 30 C -4 54, 40 84, 110 80 C 170 76, 200 50, 184 28 C 172 12, 130 8, 96 12",
  s: "M158 20 C 120 8, 52 12, 26 34 C 10 52, 44 76, 106 74 C 160 72, 192 52, 178 32",
}
