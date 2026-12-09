import type { CSSProperties } from "react"

import s from "./style.module.scss"

/**
 * Vybledlé graffiti za nástěnkou: pár tahů, dvě slova, dva pixelové shluky
 * (proti prototypu prořídlé — sekce má dýchat, rozhodnutí 3. 12. 2026).
 * Statické — „přepisování" slov a záblesky dělá TeamClient imperativně.
 */

type Stroke = { style: CSSProperties; viewBox: string; yellow?: boolean; paths: { d: string; dash?: string }[]; circle?: boolean }

const STROKES: Stroke[] = [
  { style: { left: "64%", top: "62%", width: "18%" }, viewBox: "0 0 240 120", paths: [{ d: "M8 100 C 60 10, 170 -6, 230 60 M 210 34 L 232 62 L 200 74" }] },
  { style: { left: "30%", top: "86%", width: "30%" }, viewBox: "0 0 400 40", paths: [{ d: "M4 30 C 120 -6, 280 -6, 396 26", dash: "8 12" }] },
]

const WORDS: { text: string; style: CSSProperties; big?: boolean }[] = [
  { text: "od 2012 →", style: { left: "72%", top: "88%", transform: "rotate(-4deg)" } },
  { text: "flow", style: { left: "58%", top: "46%", transform: "rotate(-8deg)" } },
]

/** Pixelové shluky: [left, top, [x, y, w, h]…]. */
const PIXELS: [string, string, [number, number, number, number][]][] = [
  ["61%", "40%", [[0, 0, 22, 5], [26, 2, 4, 4], [6, 8, 4, 4], [14, 10, 10, 3]]],
  ["85%", "94%", [[0, 0, 24, 4], [4, 6, 4, 4], [12, 7, 3, 3]]],
]

export const ROUGH_FILTER_ID = "fom-tym-rough"

export default function Faint() {
  return (
    <div className={s.faint} data-faint aria-hidden="true">
      {STROKES.map((stroke, i) => (
        <svg
          key={`s${i}`}
          className={`${s.par} ${s.stroke} ${stroke.yellow ? s.y : ""}`}
          style={stroke.style}
          viewBox={stroke.viewBox}
        >
          {stroke.circle ? <circle cx="60" cy="60" r="52" /> : null}
          {stroke.paths.map((p, k) => (
            <path key={k} d={p.d} strokeDasharray={p.dash} />
          ))}
        </svg>
      ))}
      {WORDS.map((w, i) => (
        <span key={`w${i}`} className={`${s.par} ${s.ft} ${w.big ? s.ftBig : ""}`} style={w.style}>
          {w.text}
        </span>
      ))}
      {PIXELS.map(([left, top, bits], i) => (
        <i key={`p${i}`} className={`${s.par} ${s.pxc}`} style={{ left, top }}>
          {bits.map(([x, y, w, h], k) => (
            <b key={k} style={{ left: x, top: y, width: w, height: h }} />
          ))}
        </i>
      ))}
    </div>
  )
}
