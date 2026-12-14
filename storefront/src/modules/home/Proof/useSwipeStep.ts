"use client"

import { type RefObject, useEffect, useRef } from "react"

/** Kolik px pohybu rozhodne o směru gesta. */
const INTENT = 8
/** Tah delší než tohle (nebo zlomek šířky) = další položka. */
const DIST = 64
const DIST_RATIO = 0.18
/** Rychlý švih (px/ms) stačí i kratší. */
const FLICK = 0.45
const FLICK_MIN = 24

type Opts = {
  /** −1 = předchozí, 1 = další. Jedno gesto = jeden krok. */
  onStep: (dir: 1 | -1) => void
  /** Prst / myš táhne (zastaví samo-střídání). */
  onDrag?: (dragging: boolean) => void
}

/**
 * Tažení prstem nebo myší po kartě: jeden švih = právě jedna položka.
 *
 * Svislý pohyb nechá stránce (karta má `touch-action: pan-y`, prohlížeč
 * při svislém posunu pošle `pointercancel`). Gesto začaté na tlačítku nebo
 * odkazu se nebere. Po tahu myší se spolkne klik, který by po puštění přišel.
 * `slide` se během tahu posouvá za prstem (lehký transform — i v úsporném režimu).
 */
export function useSwipeStep(
  area: RefObject<HTMLElement | null>,
  slide: RefObject<HTMLElement | null>,
  opts: Opts
) {
  const optsRef = useRef(opts)
  optsRef.current = opts

  useEffect(() => {
    const el = area.current
    if (!el) return

    let id: number | null = null
    let x0 = 0
    let y0 = 0
    let t0 = 0
    let mode: "idle" | "pending" | "drag" = "idle"
    let dx = 0

    const setSlide = (x: number, animate: boolean) => {
      const sl = slide.current
      if (!sl) return
      sl.style.transition = animate ? "transform 0.32s var(--fom-out, ease-out), opacity 0.32s" : "none"
      sl.style.transform = x ? `translate3d(${x.toFixed(1)}px, 0, 0)` : ""
      sl.style.opacity = x ? String(1 - Math.min(Math.abs(x) / 360, 0.45)) : ""
    }

    const end = (commit: boolean) => {
      const was = mode
      mode = "idle"
      const pid = id
      id = null
      if (pid !== null && el.hasPointerCapture?.(pid)) el.releasePointerCapture(pid)
      if (was !== "drag") return
      el.removeAttribute("data-dragging")
      optsRef.current.onDrag?.(false)

      const dt = Math.max(1, performance.now() - t0)
      const v = Math.abs(dx) / dt
      const far = Math.abs(dx) > Math.min(DIST, el.clientWidth * DIST_RATIO)
      const flick = v > FLICK && Math.abs(dx) > FLICK_MIN
      if (commit && (far || flick)) {
        // Nová položka nastoupí svou animací — posun hned zpět, bez dojezdu.
        setSlide(0, false)
        optsRef.current.onStep(dx < 0 ? 1 : -1)
      } else {
        setSlide(0, true)
      }

      // Klik po tahu myší (pointerup na tlačítku apod.) nesmí nic otevřít.
      const swallow = (e: Event) => {
        e.stopPropagation()
        e.preventDefault()
      }
      el.addEventListener("click", swallow, { capture: true, once: true })
      window.setTimeout(() => el.removeEventListener("click", swallow, { capture: true }), 0)
    }

    const down = (e: PointerEvent) => {
      if (mode !== "idle") return
      if (e.pointerType === "mouse" && e.button !== 0) return
      const t = e.target as Element | null
      if (t?.closest("button, a, input, textarea, select, [contenteditable='true'], [data-no-swipe]")) return
      id = e.pointerId
      x0 = e.clientX
      y0 = e.clientY
      t0 = performance.now()
      dx = 0
      mode = "pending"
    }

    const move = (e: PointerEvent) => {
      if (e.pointerId !== id || mode === "idle") return
      const mx = e.clientX - x0
      const my = e.clientY - y0
      if (mode === "pending") {
        if (Math.abs(my) > INTENT && Math.abs(my) >= Math.abs(mx)) {
          mode = "idle" // svislé gesto = scroll stránky
          id = null
          return
        }
        if (Math.abs(mx) < INTENT || Math.abs(mx) < Math.abs(my) * 1.2) return
        mode = "drag"
        t0 = performance.now()
        x0 = e.clientX - Math.sign(mx) * INTENT
        el.setPointerCapture?.(e.pointerId)
        el.setAttribute("data-dragging", "")
        window.getSelection()?.removeAllRanges()
        optsRef.current.onDrag?.(true)
      }
      dx = e.clientX - x0
      // Odpor: posun za prstem do ~40 % šířky, dál už jen málo.
      const lim = el.clientWidth * 0.4
      const shown = Math.abs(dx) < lim ? dx : Math.sign(dx) * (lim + (Math.abs(dx) - lim) * 0.25)
      setSlide(shown * 0.85, false)
      if (e.cancelable) e.preventDefault()
    }

    const up = (e: PointerEvent) => {
      if (e.pointerId === id) end(true)
    }
    const cancel = (e: PointerEvent) => {
      if (e.pointerId === id) end(false)
    }
    // Myš táhne obrázek / text — nativní „drag and drop" by gesto přerušil.
    const noNativeDrag = (e: DragEvent) => e.preventDefault()

    el.addEventListener("pointerdown", down)
    el.addEventListener("pointermove", move)
    el.addEventListener("pointerup", up)
    el.addEventListener("pointercancel", cancel)
    el.addEventListener("lostpointercapture", cancel)
    el.addEventListener("dragstart", noNativeDrag)
    return () => {
      el.removeEventListener("pointerdown", down)
      el.removeEventListener("pointermove", move)
      el.removeEventListener("pointerup", up)
      el.removeEventListener("pointercancel", cancel)
      el.removeEventListener("lostpointercapture", cancel)
      el.removeEventListener("dragstart", noNativeDrag)
      setSlide(0, false)
    }
  }, [area, slide])
}
