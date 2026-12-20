import type { CSSProperties } from "react"

import { DRAWINGS, type Drawing, type SketchName } from "./drawings"
import { rough } from "./rough"
import s from "./style.module.scss"

type Path = { d: string; kind: "fill" | "thin" | "acid" | "ink"; at: number }

/** Plné tahy se kreslí dvakrát, každý trochu jinak — jako když ruka čáru zesílí. */
const build = (drawing: Drawing): Path[] => {
  const last = drawing.strokes.length - 1
  return drawing.strokes.flatMap(({ p, curve, closed, as }, i): Path[] => {
    const line = (pass: number, jitter: number) => rough(p, { curve, closed, seed: i * 7 + pass + 1, jitter })
    const at = Math.round((i / last) * 900)
    if (as) return [{ d: line(0, as === "fill" ? 2.2 : 1), kind: as, at }]
    return [
      { d: line(0, 0.9), kind: "ink", at },
      { d: line(1, 1.7), kind: "thin", at: at + 120 },
    ]
  })
}

const cache = new Map<SketchName, Path[]>()
const pathsOf = (name: SketchName) => {
  const paths = cache.get(name) ?? build(DRAWINGS[name])
  cache.set(name, paths)
  return paths
}

/** Ručně skicovaný obrázek (ozdoba): při načtení se jednou nakreslí a stojí. */
export default function Sketch({ name, className, still }: { name: SketchName; className?: string; still?: boolean }) {
  const { text }: Drawing = DRAWINGS[name]
  return (
    <svg
      className={[s.sketch, still && s.still, className].filter(Boolean).join(" ")}
      viewBox="0 0 320 240"
      aria-hidden="true"
      focusable="false"
      data-sketch={name}
    >
      {pathsOf(name).map(({ d, kind, at }, i) => (
        <path key={i} className={s[kind]} d={d} pathLength={1} style={{ "--at": `${at}ms` } as CSSProperties} />
      ))}
      {text?.map(({ at, rotate, size, value }) => (
        <text key={value} className={s.text} fontSize={size} transform={`translate(${at[0]} ${at[1]}) rotate(${rotate})`}>
          {value}
        </text>
      ))}
    </svg>
  )
}
