import { cancelFrame, frame } from "framer-motion"

import { follow, tick } from "./ticker"

/**
 * Hloubka za myší: `draw(x, y)` dostává dojíždějící polohu myši nad plochou
 * (−1…1, střed 0) a sám napíše `transform` / `translate` těm pár prvkům, které
 * drží v refu. Záměrně ne CSS proměnná na rodiči: ta se dědí, takže prohlížeč
 * při každém pohybu myši přepočítá styly všech potomků (ve zdi čísel 166 prvků).
 *
 * Poloha plochy se čte ve fázi čtení framer-motion, kreslí se ve společných
 * hodinách (motion/ticker) a po dojetí smyčka spí. `toX`, `toY` = cíl bez dojezdu. `draw` píše prvkům, které
 * už v CSS nemají přechod na stejnou vlastnost.
 *
 * @returns úklid (inline styly si vrací volající)
 */
export function pointerDepth(
  area: HTMLElement,
  draw: (x: number, y: number, toX: number, toY: number) => void,
  {
    ease = 0.1,
    from = area,
    active,
  }: {
    /** Dojezd: podíl zbývající dráhy za snímek při 60 fps. */
    ease?: number
    /** Kde se myš poslouchá (patička: celé okno, nápis sám myš nechytá). */
    from?: HTMLElement | Window
    /** Vrátí-li false, pohyb myši se ignoruje. */
    active?: () => boolean
  } = {}
) {
  const clamp = (v: number) => Math.max(-1, Math.min(1, v))
  let px = 0
  let py = 0
  let tx = 0
  let ty = 0
  let x = 0
  let y = 0

  const clock = tick(
    (_now, dt) => {
      const f = follow(ease, dt)
      x += (tx - x) * f
      y += (ty - y) * f
      const moving = Math.abs(tx - x) + Math.abs(ty - y) > 0.002
      if (!moving) {
        x = tx
        y = ty
      }
      draw(x, y, tx, ty)
      return moving
    },
    { lane: "smooth", awake: false }
  )
  const measure = () => {
    const r = area.getBoundingClientRect()
    tx = clamp(((px - r.left) / Math.max(1, r.width)) * 2 - 1)
    ty = clamp(((py - r.top) / Math.max(1, r.height)) * 2 - 1)
    clock.wake()
  }
  const onMove = (e: Event) => {
    const p = e as PointerEvent
    if (p.pointerType !== "mouse" || (active && !active())) return
    px = p.clientX
    py = p.clientY
    frame.read(measure)
  }
  const rest = () => {
    cancelFrame(measure)
    tx = ty = 0
    clock.wake()
  }
  from.addEventListener("pointermove", onMove, { passive: true })
  from.addEventListener("pointerleave", rest)
  return () => {
    cancelFrame(measure)
    clock.stop()
    from.removeEventListener("pointermove", onMove)
    from.removeEventListener("pointerleave", rest)
  }
}
