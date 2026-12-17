"use client"

import { type MotionValue, useMotionValueEvent } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { type RefObject, useCallback, useLayoutEffect, useRef } from "react"

import { sfx } from "@/motion/sound/engine"

/**
 * Vodorovná předávka (`<Chapter exit="pan">` → další `<Chapter enter="pan">`,
 * tým → aktivity): kamera „přejede po plátně" doprava. Obě kapitoly stojí
 * přišpendlené vedle sebe a svislý scroll je posouvá doleva — stará odjede,
 * nová přijede, mezi nimi je chvíli vidět scéna HomeStage (ta se posune
 * pomaleji, paralaxa). Uprostřed jízdy kamera lehce odjede (obě se o kus
 * zmenší), na konci zase přijede.
 *
 * Nová kapitola se přišpendlí ve stejné chvíli jako předchozí (záporný horní
 * okraj jako u Paste) a pod sebou má „předsádku" stejně dlouhou jako
 * rozpěrka předchozí — její vlastní úsek (karty aktivit) začne až po jízdě.
 * Předchozí má před jízdou krátké zastavení (PAN_DWELL), ať se dá dočíst.
 *
 * Průběh nástupu (jízda + úvod PAN_INTRO, 0–1) dostane sekce přes `panIn` (karty aktivit z něj skládají
 * skoky) a scéna přes `pan` z HomeStage.
 */

/** Zastavení před jízdou (podíl výšky okna scrollu). */
export const PAN_DWELL = 0.45
/**
 * Úsek po jízdě (podíl výšky okna scrollu), kdy příchozí sekce stojí a dohrává
 * nástup (`progress` dojede do 1). Teprve pak začne její vlastní úsek.
 */
export const PAN_INTRO = 1.1
/** Část úvodu, kdy nástup už je hotový a sekce jen stojí (než se rozjede řada). */
const INTRO_REST = 0.18
/** Mezera mezi kapitolami při jízdě (podíl šířky okna). */
const GAP = 0.1

export const panEase = (p: number) => {
  const t = Math.max(0, Math.min(1, p))
  return t * t * (3 - 2 * t)
}

/** Posun kapitoly (px) pro průběh `e`: odcházející 0 → −1, přicházející 1 → 0. */
export const panShift = (e: number, w: number) => e * w * (1 + GAP)

/** Kamera uprostřed jízdy lehce odjede. */
export const panScale = (e: number) => 1 - 0.06 * Math.sin(Math.PI * e)

export function usePanIn({
  on,
  wrapRef,
  innerRef,
  leadRef,
  top,
  x,
  scale,
  progress,
  stagePan,
  intro = 0,
}: {
  on: boolean
  wrapRef: RefObject<HTMLDivElement | null>
  innerRef: RefObject<HTMLDivElement | null>
  /** Předsádka: drží kapitolu přišpendlenou, než předchozí odjede. */
  leadRef: RefObject<HTMLDivElement | null>
  /** Kde kapitola zastaví (px od horního okraje okna). */
  top: number
  x: MotionValue<number>
  scale: MotionValue<number>
  /** Průběh jízdy pro sekci (`panIn`). */
  progress: MotionValue<number>
  /** Průběh jízdy pro scénu HomeStage. */
  stagePan?: MotionValue<number>
  /** Úsek po jízdě (px dokumentu), kdy sekce dohrává nástup (`PAN_INTRO`). */
  intro?: number
}) {
  const scrollY = usePageScrollY()
  /** Scroll, kdy jízda začne, a její délka (px dokumentu). */
  const geo = useRef({ start: Infinity, len: 1, w: 0, intro: 0 })
  /** Poslední průběh — svist kamery, když jízda vyrazí (tam i zpět). */
  const lastP = useRef(-1)

  const paint = useCallback(
    (sy: number) => {
      const g = geo.current
      if (g.start === Infinity) return
      const p = Math.max(0, Math.min(1, (sy - g.start) / g.len))
      // nástup sekce: jízda + úvod (bez klidného konce úvodu)
      const q = Math.max(0, Math.min(1, (sy - g.start) / (g.len + g.intro * (1 - INTRO_REST))))
      const lp = lastP.current
      if (lp >= 0 && sfx.on) {
        if (lp <= 0.02 && p > 0.02) sfx.whoosh(1, 1.1, 0.24)
        else if (lp >= 0.98 && p < 0.98) sfx.whoosh(-1, 1.1, 0.24)
      }
      lastP.current = p
      const e = panEase(p)
      x.set(panShift(1 - e, g.w))
      scale.set(panScale(e))
      progress.set(q)
      stagePan?.set(p)
      const inner = innerRef.current
      // jen při změně: i stejná hodnota nutí prohlížeč přepočítat styly sekce
      if (inner && inner.inert !== p < 0.5) inner.inert = p < 0.5
    },
    [x, scale, progress, stagePan, innerRef]
  )

  useMotionValueEvent(scrollY, "change", paint)

  useLayoutEffect(() => {
    const wrap = wrapRef.current
    const lead = leadRef.current
    const prev = wrap?.previousElementSibling as HTMLElement | null
    const stage = wrap?.parentElement
    if (!on || !wrap || !lead || !prev || !stage) return
    const inner = innerRef.current
    const prevInner = prev.firstElementChild as HTMLElement | null
    const prevSpacer = prev.lastElementChild as HTMLElement | null

    const measure = () => {
      const prevTop = parseFloat(getComputedStyle(prev).getPropertyValue("--top")) || 0
      const prevTrack = parseFloat(getComputedStyle(prev).getPropertyValue("--track")) || 0
      const spacerH = prevSpacer?.offsetHeight ?? 0
      // Přišpendlit spolu s předchozí (jako Paste) a držet, dokud její rozpěrka neodjede.
      wrap.style.marginTop = `${top - prevTop - (prevInner?.offsetHeight ?? 0) - spacerH}px`
      lead.style.height = `${spacerH}px`
      const pinAt = Math.max(0, wrap.getBoundingClientRect().top + window.scrollY - top)
      geo.current = {
        start: pinAt + prevTrack,
        len: Math.max(1, spacerH - prevTrack),
        w: document.documentElement.clientWidth,
        intro,
      }
      paint(scrollY.get())
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(stage)
    return () => {
      ro.disconnect()
      geo.current = { start: Infinity, len: 1, w: 0, intro: 0 }
      wrap.style.marginTop = ""
      lead.style.height = ""
      x.set(0)
      scale.set(1)
      progress.set(1)
      stagePan?.set(0)
      if (inner) inner.inert = false
    }
  }, [on, top, intro, wrapRef, innerRef, leadRef, scrollY, paint, x, scale, progress, stagePan])
}
