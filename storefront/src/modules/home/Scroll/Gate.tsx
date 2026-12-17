"use client"

import { cubicBezier, useMotionValueEvent } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react"

import { EASE } from "@/motion/tokens"

import s from "./style.module.scss"

/**
 * Příchod kapitoly filmovou clonou (`<Chapter enter="gate">`, Tým).
 *
 * Kapitola během příjezdu stojí na svém místě pod lištou (protiposun `translate`
 * přesně o to, o co by jinak vyjela zdola) a ukazuje se štěrbinou uprostřed
 * okna (`clip-path`). Předchozí kapitola mezitím pohasne (`exit="dim"`).
 *
 *   0–8 %     žlutá vlasová čára se natáhne od středu do stran
 *   8–42 %    štěrbina se rozevře na širokoúhlý pás (2,39 : 1)
 *   42–60 %   pás stojí, v rohu klapka s názvem a běžícím časovým kódem
 *   60–86 %   pás se otevře na celé okno, čáry zhasnou
 *
 * Všechno je `translate` / `clip-path` / `transform` / `opacity` — nic se
 * nepřepočítává. Průběh jde přímo ze scrollu (Lenis ho už vyhlazuje).
 */

const out = cubicBezier(...EASE.out)
const inOut = cubicBezier(...EASE.inOut)
const seg = (a: number, b: number, v: number) => Math.max(0, Math.min(1, (v - a) / (b - a)))
const pad = (n: number) => String(n).padStart(2, "0")

export type GateRefs = {
  top: RefObject<HTMLSpanElement | null>
  bottom: RefObject<HTMLSpanElement | null>
  slate: RefObject<HTMLDivElement | null>
  code: RefObject<HTMLElement | null>
}

export function useGate({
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
  /** Kde kapitola zastaví (px od horního okraje okna). */
  top: number
  vh: number
  /** Výška kapitoly. */
  h: number
}): GateRefs {
  const topRef = useRef<HTMLSpanElement>(null)
  const bottomRef = useRef<HTMLSpanElement>(null)
  const slateRef = useRef<HTMLDivElement>(null)
  const codeRef = useRef<HTMLElement>(null)
  const refs = useMemo(
    () => ({ top: topRef, bottom: bottomRef, slate: slateRef, code: codeRef }),
    []
  )

  /*
   * Průběh `a`: 0 = předchozí kapitola právě začíná odcházet (horní hrana
   * této kapitoly stojí na její spodní hraně — u vysoké sekce spodek okna,
   * u nízké výš), 1 = tato kapitola stojí pod lištou. Poloha v dokumentu se
   * měří jednou (a při změně výšky stránky); za scrollu jen počty.
   */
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

  const paint = useCallback(
    (y: number) => {
      const inner = innerRef.current
      if (!inner) return
      const { doc, from } = geo.current
      const a = (from - (doc - y)) / (from - top)
      const hideMarks = () => {
        if (slateRef.current) slateRef.current.style.opacity = "0"
        topRef.current?.style.setProperty("opacity", "0")
        bottomRef.current?.style.setProperty("opacity", "0")
      }
      if (!on || a >= 1 || !h || !vh) {
        inner.style.translate = ""
        inner.style.clipPath = ""
        hideMarks()
        return
      }
      if (a <= 0) {
        // Ještě nepřijela: schovaná (u nízké předchozí sekce by jinak vykukovala).
        inner.style.translate = ""
        inner.style.clipPath = "inset(50% 0 50% 0)"
        hideMarks()
        return
      }
      const travel = from - top
      const win = vh - top
      const cy = win / 2
      const box = Math.min(win * 0.4, document.documentElement.clientWidth / 2.39 / 2)
      const full = Math.max(cy, h - cy) + 4
      const draw = out(seg(0, 0.08, a))
      const open = inOut(seg(0.08, 0.42, a))
      const wide = inOut(seg(0.6, 0.86, a))
      const half = 0.75 + (box - 0.75) * open + (full - box) * wide

      inner.style.translate = `0 ${(-(1 - a) * travel).toFixed(1)}px`
      inner.style.clipPath = `inset(${Math.max(0, cy - half).toFixed(1)}px 0 ${Math.max(0, h - cy - half).toFixed(1)}px 0)`

      const fade = String(1 - seg(0.72, 0.86, a))
      const line = (el: HTMLSpanElement | null, y: number) => {
        if (!el) return
        el.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0) scaleX(${draw.toFixed(3)})`
        el.style.opacity = fade
      }
      line(topRef.current, cy - half)
      line(bottomRef.current, cy + half - 2)

      const slate = slateRef.current
      if (slate) {
        slate.style.transform = `translate3d(0, ${(cy - half + 18).toFixed(1)}px, 0)`
        slate.style.opacity = String(seg(0.24, 0.38, a) * (1 - seg(0.62, 0.72, a)))
      }
      const code = codeRef.current
      if (code) {
        const frames = Math.floor(a * 24 * 6)
        code.textContent = `00:00:${pad(Math.floor(frames / 24))}:${pad(frames % 24)}`
      }
    },
    [on, innerRef, top, vh, h]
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
    // Výška stránky nad kapitolou se může změnit (fotky, písmo) — přeměřit.
    const ro = stage ? new ResizeObserver(again) : null
    if (stage) ro?.observe(stage)
    return () => {
      ro?.disconnect()
      if (!inner) return
      inner.style.translate = ""
      inner.style.clipPath = ""
    }
  }, [paint, measure, scrollY, innerRef, wrapRef])

  return refs
}

/** Čáry clony a klapka (uvnitř kapitoly, ořezané štěrbinou spolu s ní). */
export function GateMarks({ refs, label }: { refs: GateRefs; label?: string }) {
  return (
    <div className={s.gate} aria-hidden="true">
      <span ref={refs.top} className={s.gateLine} />
      <span ref={refs.bottom} className={s.gateLine} />
      <div ref={refs.slate} className={s.slate}>
        <i className={s.rec} />
        {label ? <b>{label}</b> : null}
        <code ref={refs.code}>00:00:00:00</code>
      </div>
    </div>
  )
}
