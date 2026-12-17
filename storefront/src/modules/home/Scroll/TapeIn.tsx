"use client"

import { cubicBezier, useMotionValueEvent } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react"

import { EASE } from "@/motion/tokens"

import s from "./style.module.scss"

/**
 * Příchod kapitoly jako plakát (`<Chapter enter="tape">`, čísla po hero).
 *
 * Předchozí kapitola se utrhla (`exit="tear"`) a na zdi zůstal její spodní
 * pruh. Tahle kapitola nevyjede zdola: stojí na svém místě pod lištou
 * (protiposun `translate`, jako u clony) a během předávky se shora přinese,
 * dosedne, trochu se zhoupne a přilepí páskami v rozích.
 *
 *   0–4 %     schovaná nad oknem
 *   4–58 %    spouští se shora, natočená a o kousek větší (blíž k oku)
 *   58–80 %   dosedla — dozvuk zhoupnutí
 *   54–86 %   pásky se jedna po druhé plácnou na rohy
 *
 * Pásky na konci zůstanou (patří k plakátu). Vše `translate` / `rotate` /
 * `scale` / `clip-path` / `opacity`.
 */

const out = cubicBezier(...EASE.out)
const seg = (a: number, b: number, v: number) => Math.max(0, Math.min(1, (v - a) / (b - a)))

/** Kdy se která páska plácne (podíl příchodu). */
const TAPES = [
  [0.54, 0.64],
  [0.6, 0.7],
  [0.68, 0.78],
  [0.74, 0.86],
] as const

export function useTapeIn({
  on,
  wrapRef,
  innerRef,
  top,
  vh,
  h,
}: {
  on: boolean
  wrapRef: RefObject<HTMLDivElement | null>
  innerRef: RefObject<HTMLDivElement | null>
  top: number
  vh: number
  h: number
}) {
  const tapesRef = useRef<HTMLDivElement>(null)
  const scrollY = usePageScrollY()
  const geo = useRef({ doc: 0, from: 0 })

  const measure = useCallback(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const prev = wrap.previousElementSibling as HTMLElement | null
    const prevInner = prev?.firstElementChild as HTMLElement | null
    const prevTop = prev ? parseFloat(getComputedStyle(prev).getPropertyValue("--top")) || 0 : 0
    const prevEdge = prevInner ? prevTop + prevInner.offsetHeight : vh
    geo.current = {
      doc: wrap.getBoundingClientRect().top + window.scrollY,
      from: Math.max(top + 1, Math.min(vh, prevEdge)),
    }
  }, [wrapRef, top, vh])

  const tapes = useCallback(
    (a: number) => {
      const list = tapesRef.current ? (Array.from(tapesRef.current.children) as HTMLElement[]) : []
      list.forEach((el, i) => {
        const [from, to] = TAPES[i % TAPES.length]
        const k = a >= 1 ? 1 : seg(from, to, a)
        const e = out(k)
        el.style.opacity = k > 0 ? "1" : "0"
        el.style.scale = (1.6 - 0.6 * e).toFixed(3)
        el.style.translate = `0 ${(-14 * (1 - e)).toFixed(1)}px`
      })
    },
    []
  )

  const paint = useCallback(
    (y: number) => {
      const inner = innerRef.current
      if (!inner) return
      const { doc, from } = geo.current
      const a = (from - (doc - y)) / (from - top)
      if (!on || a >= 1 || !h || !vh) {
        inner.style.translate = ""
        inner.style.rotate = ""
        inner.style.scale = ""
        inner.style.clipPath = ""
        tapes(1)
        return
      }
      if (a <= 0.04) {
        inner.style.translate = ""
        inner.style.rotate = ""
        inner.style.scale = ""
        inner.style.clipPath = "inset(0 0 100% 0)"
        tapes(0)
        return
      }
      const travel = from - top
      const counter = -(1 - a) * travel
      const k = out(seg(0.04, 0.58, a))
      // Z výšky: celý plakát nad horním okrajem okna, pak dolů na místo.
      const drop = -(top + h + 80) * (1 - k)
      const swing = seg(0.58, 0.8, a)
      const sway = Math.sin(swing * Math.PI * 2) * (1 - swing) * 0.9
      const rot = -3.2 * (1 - k) + sway
      const lift = 1 + 0.025 * (1 - k)

      inner.style.clipPath = ""
      inner.style.translate = `0 ${(counter + drop).toFixed(1)}px`
      inner.style.rotate = `${rot.toFixed(3)}deg`
      inner.style.scale = lift.toFixed(4)
      tapes(a)
    },
    [on, innerRef, top, vh, h, tapes]
  )

  useMotionValueEvent(scrollY, "change", paint)
  useEffect(() => {
    const inner = innerRef.current
    const stage = wrapRef.current?.parentElement
    const again = () => {
      measure()
      paint(scrollY.get())
    }
    again()
    const ro = stage ? new ResizeObserver(again) : null
    if (stage) ro?.observe(stage)
    return () => {
      ro?.disconnect()
      if (!inner) return
      inner.style.translate = ""
      inner.style.rotate = ""
      inner.style.scale = ""
      inner.style.clipPath = ""
    }
  }, [paint, measure, scrollY, innerRef, wrapRef])

  return useMemo(() => ({ tapesRef }), [])
}

/** Pásky v rozích plakátu (uvnitř kapitoly, nad sekcí). */
export function TapeMarks({ tapesRef }: { tapesRef: RefObject<HTMLDivElement | null> }) {
  return (
    <div ref={tapesRef} className={s.tapes} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </div>
  )
}
