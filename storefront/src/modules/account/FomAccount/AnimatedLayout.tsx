"use client"

import { motion, useReducedMotion } from "framer-motion"
import { useLayoutEffect, useRef, useState, type ReactNode } from "react"

import { accountEase } from "../motion"

/**
 * Přechod mezi sekcemi účtu bez závoje stránky (PageTransition ho mezi
 * stránkami `/account` vynechá): levá lišta stojí, papírový panel plynule
 * změní výšku na novou stránku a nový obsah se prolne a zvedne dovnitř.
 *
 * Výška se měří ResizeObserverem na vnitřním obalu a animuje se jako
 * skutečná `height` (ne `layout` transformem — ten by obsah roztáhl). Ořez
 * (`overflow: clip`) jen během animace, jinak by usekl vyskakovací prvky
 * (kalendář, nabídky) přesahující panel.
 *
 * App Router po změně cesty starou stránku hned nahradí, proto tu není
 * odchodová animace — jen příchod nové; s plynulou výškou to působí jako
 * jedna souvislá změna rozvržení.
 */
export default function AnimatedLayout({ routeKey, children }: { routeKey: string; children: ReactNode }) {
  const reduced = useReducedMotion()
  const inner = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number | "auto">("auto")
  const [moving, setMoving] = useState(false)

  useLayoutEffect(() => {
    const el = inner.current
    if (!el || typeof ResizeObserver === "undefined") return
    const measure = () => setHeight(el.offsetHeight)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  if (reduced) return <div>{children}</div>

  return (
    <motion.div
      initial={false}
      animate={{ height }}
      transition={{ duration: 0.5, ease: accountEase }}
      onAnimationStart={() => setMoving(true)}
      onAnimationComplete={() => setMoving(false)}
      style={{ overflow: moving ? "clip" : "visible" }}
    >
      <div ref={inner}>
        <motion.div
          key={routeKey}
          initial={{ opacity: 0, y: "1.2vh" }}
          animate={{ opacity: 1, y: "0vh" }}
          transition={{ duration: 0.45, ease: accountEase }}
        >
          {children}
        </motion.div>
      </div>
    </motion.div>
  )
}
