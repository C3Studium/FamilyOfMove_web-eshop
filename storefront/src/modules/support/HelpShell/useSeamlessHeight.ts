"use client"

import { useLayoutEffect, useRef, type RefObject } from "react"

/** ms — změna výšky obsahu (stejně dlouho jako příjezd, `vin`). */
const HEIGHT_MS = 450

/**
 * Plynulá výška obsahu při výměně (`swap`): ze staré výšky na novou, jako
 * panel účtu. Mimo výměnu je výška `auto` — rozbalená otázka nebo chyba ve
 * formuláři se tak nikdy neořízne ani nezpozdí.
 *
 * Počítá se jen s tím, co je v okně vidět: dlouhý dokument by jinak protáhl
 * stránku o tisíce pixelů pod okrajem. `skip()` vynechá výměny, kde by kratší
 * stránka uřízla cíl posunu (Zpět, kotva).
 */
export function useSeamlessHeight(box: RefObject<HTMLElement | null>, swap: string, skip: () => boolean) {
  const last = useRef(0)
  const running = useRef<Animation | null>(null)
  const seen = useRef(swap)

  // Poslední vykreslená výška (i uprostřed změny) — odtud další změna navazuje.
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      last.current = el.offsetHeight
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      running.current?.cancel()
    }
  }, [box])

  useLayoutEffect(() => {
    const el = box.current
    if (!el || seen.current === swap) return
    seen.current = swap
    running.current?.cancel()
    if (skip() || !last.current) return
    // Kousek pod okno, ať hrana změny není vidět.
    const limit = Math.max(0, document.documentElement.clientHeight - el.getBoundingClientRect().top) + 160
    const from = Math.min(last.current, limit)
    const to = Math.min(el.offsetHeight, limit)
    if (Math.abs(from - to) < 8) return
    el.style.overflowY = "clip"
    const a = el.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: HEIGHT_MS,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    })
    running.current = a
    const done = () => {
      if (running.current !== a) return
      running.current = null
      el.style.overflowY = ""
    }
    a.onfinish = done
    a.oncancel = done
    // `skip` čte jen aktuální stav (refy) ve chvíli výměny.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [box, swap])
}
