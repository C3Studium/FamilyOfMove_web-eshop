/*
 * VYGENEROVÁNO — needituj.
 *
 * Zdroj: src/styles/system/_colors.scss · generátor: scripts/gen-palette.mjs
 *
 * Barvy se mění v tom SCSS. Tenhle soubor z něj vzniká, aby měl JavaScript stejné
 * hodnoty jako CSS — pro framer-motion, které interpoluje mezi konkrétními barvami,
 * a pro WebGL, které dostává pole hodnot. Obojí `var(--token)` nespolkne.
 *
 * V CSS sahej po `var(--token)`, ne po tomhle. Tohle je jen pro JavaScript.
 */

export const palette = {
  "ambientShowcase1": "#ececec",
  "black03": "#222222",
  "clay24": "#777777",
  "cream06": "#ececec",
  "cream09": "#f3f3f3",
  "fomAcid": "#fdf202",
  "fomBall": "#ffc400",
  "fomBlack": "#111111",
  "fomCard": "#fbf9f4",
  "fomDarkBg": "#141311",
  "fomDarkCard": "#1f1d1a",
  "fomDarkInk": "#ece7de",
  "fomDarkMute": "#9a9488",
  "fomInk": "#111111",
  "fomLight": "#efebe4",
  "fomMute": "#6d6960",
  "fomPaper": "#efebe4",
  "fomPaper2": "#f7f4ec",
  "fomRed": "#e63b2e",
  "ink05": "#202020",
  "olive15": "#7a7a7a",
  "sage01": "#b4b4b4",
  "selectCream": "#f9f9f9",
  "stateError": "#4f4f4f",
  "white": "#ffffff",
} as const

export type PaletteToken = keyof typeof palette

/** Barva jako `rgb(r g b / alpha)` — pro místa, kde je potřeba průhlednost. */
export function alpha(token: PaletteToken, a: number): string {
  const hex = palette[token]
  const n = parseInt(hex.slice(1), 16)
  return `rgb(${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255} / ${a})`
}
