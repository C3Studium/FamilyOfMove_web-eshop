"use client"

import { type RefObject, useEffect } from "react"

import { pointerDepth } from "@/motion/pointer-depth"

type Block = RefObject<HTMLElement | null>

/**
 * Myš nad zdí čísel natočí čtyři bloky (zdi s čísly, nadpis, „Psali o nás",
 * recenze) — každý v jiné hloubce, takže zeď působí vrstveně (3D). Píše se
 * přímo `transform` bloku; klidová poloha je v CSS. Takty (useProofBeats)
 * animují jen `translate` / `rotate` / `scale`, o vlastnost se neperou.
 * Jen desktop s předávkami (`on`) a myš.
 */
export function useWallTilt(
  panelRef: Block,
  { walls, head, press, reviews }: { walls: Block; head: Block; press: Block; reviews: Block },
  on: boolean
) {
  useEffect(() => {
    const panel = panelRef.current
    if (!on || !panel) return
    /** Natočení (°) a posun (px) na kraji plochy, `z` = vzdálenost od oka. */
    const blocks = [
      { ref: walls, rx: 1.25, ry: -1.75, x: -3, y: -2, z: 0 },
      { ref: head, rx: 0, ry: 0, x: -5, y: -3, z: 30 },
      { ref: press, rx: -1.5, ry: 2, x: -7, y: -4.5, z: 50 },
      { ref: reviews, rx: -2, ry: 2.5, x: -10, y: -6, z: 80 },
    ]
    const stop = pointerDepth(
      panel,
      (mx, my) => {
        for (const b of blocks) {
          if (!b.ref.current) continue
          b.ref.current.style.transform =
            `perspective(1500px) rotateX(${(my * b.rx).toFixed(3)}deg) rotateY(${(mx * b.ry).toFixed(3)}deg) ` +
            `translate3d(${(mx * b.x).toFixed(2)}px, ${(my * b.y).toFixed(2)}px, ${b.z}px)`
        }
      },
      { ease: 0.08 }
    )
    return () => {
      stop()
      for (const b of blocks) if (b.ref.current) b.ref.current.style.transform = ""
    }
  }, [panelRef, walls, head, press, reviews, on])
}
