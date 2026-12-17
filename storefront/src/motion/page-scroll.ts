"use client"

/**
 * Poloha scrollu stránky — jedna hodnota pro celý web.
 *
 * `useScroll()` z framer-motion si v každém použití založí vlastní měření:
 * v každém snímku scrollu pak každé čte `scrollTop`, `scrollHeight`,
 * `clientHeight` a počítá rozsahy. Na úvodní stránce jich bylo přes dvacet
 * (každá kapitola tři) a na slabém notebooku stály přes půl vteřiny za průjezd.
 * Tady se měří jednou a všichni poslouchají totéž. Chová se stejně: hodnota se
 * mění ve snímku framer-motion, ve stejné fázi jako `useScroll()`.
 *
 * Jen poloha celé stránky. Pro průběh podle prvku je `useDocProgress`
 * (motion/scroll-geometry), pro jiný posuvný prvek `useScroll({ container })`.
 */
import { type MotionValue, motionValue, scrollInfo } from "framer-motion"
import { useEffect } from "react"

const pageY = motionValue(0)
let started = false

/** Posluchač zůstává po celou dobu stránky — je jeden a bez scrollu nic nestojí. */
function start() {
  if (started || typeof window === "undefined") return
  started = true
  scrollInfo(({ y }) => pageY.set(y.current))
}

export function usePageScrollY(): MotionValue<number> {
  useEffect(start, [])
  return pageY
}
