"use client"

import { cancelFrame, frame } from "framer-motion"
import { type RefObject, useEffect } from "react"

/**
 * Myš nad zdí čísel → `--mx`, `--my` (−0,5…0,5) na panelu. Bloky zdi (zdi
 * s čísly, „Psali o nás", recenze, nadpis) z nich v CSS skládají natočení
 * a posun — každý v jiné hloubce, takže zeď působí vrstveně (3D).
 * Jen desktop s předávkami (`on`) a myš; plynulost dělá CSS přechod.
 *
 * Snímek framer-motion: rozměr panelu se čte ve fázi čtení, proměnné se
 * píšou ve fázi kreslení — jednou za snímek, ne v každé události myši.
 */
export function useWallTilt(panelRef: RefObject<HTMLElement | null>, on: boolean) {
  useEffect(() => {
    const panel = panelRef.current
    if (!on || !panel) return
    let queued = false
    let px = 0
    let py = 0
    let inside = false
    let mx = 0
    let my = 0
    const measure = () => {
      if (!inside) {
        mx = my = 0
        return
      }
      const r = panel.getBoundingClientRect()
      mx = (px - r.left) / (r.width || 1) - 0.5
      my = (py - r.top) / (r.height || 1) - 0.5
    }
    const push = () => {
      queued = false
      panel.style.setProperty("--mx", mx.toFixed(3))
      panel.style.setProperty("--my", my.toFixed(3))
    }
    const queue = () => {
      if (queued) return
      queued = true
      frame.read(measure)
      frame.render(push)
    }
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return
      px = e.clientX
      py = e.clientY
      inside = true
      queue()
    }
    const leave = () => {
      inside = false
      queue()
    }
    panel.addEventListener("pointermove", move, { passive: true })
    panel.addEventListener("pointerleave", leave)
    return () => {
      cancelFrame(measure)
      cancelFrame(push)
      panel.removeEventListener("pointermove", move)
      panel.removeEventListener("pointerleave", leave)
      panel.style.removeProperty("--mx")
      panel.style.removeProperty("--my")
    }
  }, [panelRef, on])
}
