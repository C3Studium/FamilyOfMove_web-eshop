"use client"

// Logo v hlavičce: na najetí myší míček vyskočí z „o" zpátky po žluté čáře na
// hranu šipky, při odjetí doskočí zpátky do „o" a znovu se naplní
// (prototyp `family-of-move-loader`, „HEADER LOGO + HOVER").
//
// Logo samo je obrázek (`/fom/logo/fom-lockup.svg`, míček v něm je napečený).
// Tahle vrstva leží přesně přes obrázek a kreslí jen míček; po dobu skoku
// obrázku zamaskuje napečený míček (`mask-image`) a po návratu masku zase
// sundá — obě kresby míčku jsou ve stejném místě stejně velké.
//
// Jen jemný ukazatel (myš, trackpad); bez animace při tlumeném pohybu
// (`useSiteReducedMotion()` i `@include reduced-motion` → vrstva má
// `display: none` a nic se nespustí). Během opony (`data-preload`) nic.

import { useEffect, useRef } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { palette } from "@/styles/palette.generated"

import { BR, HOLE, HOVER, LOCKUP, PREC, bump, clamp, io, lerp } from "./data"
import styles from "./style.module.scss"

const LOGO_SELECTOR = "[data-fom-logo]"
/** Obrys míčku: vnější poloměr = BR, stejně jako napečený plný míček v logu. */
const RING = 3.6
const R = BR - RING / 2
/** Maska napečeného míčku v obrázku: elipsa v procentech rozměrů obrázku. */
const HIDE_R = BR + 1.5
const MASK = (() => {
  const pct = (v: number) => `${v.toFixed(3)}%`
  const cx = pct(((HOLE[0] + LOCKUP.x) / LOCKUP.w) * 100)
  const cy = pct(((HOLE[1] + LOCKUP.y) / LOCKUP.h) * 100)
  const rx = pct((HIDE_R / LOCKUP.w) * 100)
  const ry = pct((HIDE_R / LOCKUP.h) * 100)
  return `radial-gradient(${rx} ${ry} at ${cx} ${cy}, transparent 96%, black 100%)`
})()

export default function FomLogoHover() {
  const wrapRef = useRef<HTMLSpanElement>(null)
  const ballRef = useRef<SVGCircleElement>(null)
  const reduced = useSiteReducedMotion()

  useEffect(() => {
    const wrap = wrapRef.current
    const ball = ballRef.current
    const link = wrap?.closest("a")
    const img = link?.querySelector<HTMLElement>(LOGO_SELECTOR)
    if (reduced || !wrap || !ball || !link || !img) return undefined
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)")

    // Poloha na precision čáře: 1 = v „o", 0 = na hraně šipky.
    let cur = 1
    let u0 = 1
    let target = 1
    let t0 = 0
    let crouch = 0
    let dur: number = HOVER.dur
    let raf = 0
    let on = false

    const place = () => {
      const parent = wrap.offsetParent as HTMLElement | null
      if (!parent) return false
      const pr = parent.getBoundingClientRect()
      const ir = img.getBoundingClientRect()
      if (ir.width <= 0 || ir.height <= 0) return false
      wrap.style.left = `${ir.left - pr.left - parent.clientLeft}px`
      wrap.style.top = `${ir.top - pr.top - parent.clientTop}px`
      wrap.style.width = `${ir.width}px`
      wrap.style.height = `${ir.height}px`
      return true
    }

    const show = () => {
      on = true
      wrap.setAttribute("data-on", "")
      img.style.setProperty("mask-image", MASK)
      img.style.setProperty("-webkit-mask-image", MASK)
    }

    const hide = () => {
      on = false
      wrap.removeAttribute("data-on")
      img.style.removeProperty("mask-image")
      img.style.removeProperty("-webkit-mask-image")
    }

    const draw = (now: number) => {
      const tl = (now - t0) / 1000
      let sx = 1
      let sy = 1
      let ang = 0
      const dir = Math.sign(target - u0) || 1
      if (tl < crouch) {
        // přikrčení před odrazem
        cur = u0
        const k = bump(tl / crouch) * 0.3
        sx += k
        sy -= k
      } else if (tl < crouch + dur) {
        const k = io((tl - crouch) / dur)
        cur = lerp(u0, target, k)
        const a = PREC.f(clamp(cur - 0.01 * dir))
        const b = PREC.f(clamp(cur + 0.01 * dir))
        ang = Math.atan2(b[1] - a[1], b[0] - a[0]) * 57.3
        const st = 0.25 * bump(k)
        sx = 1 + st
        sy = 1 - st * 0.5
      } else {
        // dopad
        cur = target
        const k = bump((tl - crouch - dur) / HOVER.land) * 0.32
        sx += k
        sy -= k
      }
      const p = PREC.f(cur)
      const landed = target === 1 && tl >= crouch + dur
      ball.setAttribute("fill", landed ? palette.fomBall : "none")
      ball.setAttribute(
        "transform",
        `translate(${p[0].toFixed(2)} ${p[1].toFixed(2)}) rotate(${ang.toFixed(1)}) scale(${sx.toFixed(3)} ${sy.toFixed(3)})`,
      )
      if (tl >= crouch + dur + HOVER.land) {
        raf = 0
        // zpátky v „o": přebírá zase napečený míček v obrázku
        if (target === 1) hide()
        return
      }
      raf = requestAnimationFrame(draw)
    }

    const jump = (to: 0 | 1) => {
      if (target === to) return
      if (!on) {
        if (!fine.matches) return
        if (document.documentElement.hasAttribute("data-preload")) return
        if (window.getComputedStyle(wrap).display === "none") return
        if (!place()) return
        show()
      }
      // z klidu se odrazí s přikrčením; rozjetý skok se jen otočí z místa, kde je
      const resting = !raf
      u0 = cur
      target = to
      crouch = resting ? HOVER.crouch : 0
      dur = HOVER.dur * Math.max(0.35, Math.abs(to - u0))
      t0 = performance.now()
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(draw)
    }

    const enter = (event: PointerEvent) => {
      if (event.pointerType === "mouse" || event.pointerType === "pen") jump(0)
    }
    const leave = () => {
      if (on) jump(1)
    }
    link.addEventListener("pointerenter", enter)
    link.addEventListener("pointerleave", leave)

    return () => {
      link.removeEventListener("pointerenter", enter)
      link.removeEventListener("pointerleave", leave)
      cancelAnimationFrame(raf)
      hide()
    }
  }, [reduced])

  return (
    <span ref={wrapRef} className={styles.hover} aria-hidden="true">
      <svg viewBox={`0 0 ${LOCKUP.w} ${LOCKUP.h}`} focusable="false">
        <g transform={`translate(${LOCKUP.x} ${LOCKUP.y})`}>
          <circle
            ref={ballRef}
            r={R}
            fill="none"
            stroke={palette.fomBall}
            strokeWidth={RING}
            transform={`translate(${HOLE[0].toFixed(2)} ${HOLE[1].toFixed(2)})`}
          />
        </g>
      </svg>
    </span>
  )
}
