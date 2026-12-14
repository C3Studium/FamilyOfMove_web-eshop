"use client"

import { type RefObject, useEffect, useLayoutEffect, useRef } from "react"

/** Kroky půlení — 7 kroků = přesnost < 1 % rozsahu písma. */
const STEPS = 7

/**
 * Text recenze se vejde do pevného místa na kartě: čím delší recenze, tím
 * menší písmo.
 *
 * `inner` nese proměnnou `--t` (0 = největší písmo, 1 = nejmenší); CSS z ní
 * počítá velikost nadpisu i úryvku (`reviews.module.scss`, `.fit`). Hook
 * půlením najde nejmenší `--t`, při kterém je `inner` nanejvýš tak vysoký
 * jako `box`. Když se text nevejde ani při nejmenším písmu, úryvek dostane
 * `--lines` (kolik celých řádků se vejde) a `data-clamped` → CSS ho utne
 * výpustkou na celém řádku; celý text otevře „Celá recenze".
 *
 * Měří znovu při změně obsahu (`key`, úpravy ve Studiu), velikosti boxu
 * (ResizeObserver) a po dočtení písem (`document.fonts`).
 */
export function useFitText(
  box: RefObject<HTMLElement | null>,
  inner: RefObject<HTMLElement | null>,
  key: unknown
) {
  const fitRef = useRef<() => void>(() => {})

  fitRef.current = () => {
    const b = box.current
    const el = inner.current
    if (!b || !el) return
    const avail = b.clientHeight
    if (!avail) return

    const clampEl = el.querySelector<HTMLElement>("[data-fit-clamp]")
    el.removeAttribute("data-clamped")
    el.style.removeProperty("--lines")

    // offsetHeight = rozvržení bez transformací (tah, natočení karty myší).
    const fits = (t: number) => {
      el.style.setProperty("--t", String(t))
      return el.offsetHeight <= avail
    }

    if (fits(0)) return
    if (!fits(1)) {
      if (!clampEl) return
      const lh = parseFloat(getComputedStyle(clampEl).lineHeight) || 20
      const over = el.offsetHeight - avail
      const lines = Math.max(1, Math.floor((clampEl.offsetHeight - over) / lh))
      el.style.setProperty("--lines", String(lines))
      el.setAttribute("data-clamped", "")
      return
    }
    let lo = 0
    let hi = 1
    for (let i = 0; i < STEPS; i++) {
      const mid = (lo + hi) / 2
      if (fits(mid)) hi = mid
      else lo = mid
    }
    el.style.setProperty("--t", hi.toFixed(3))
  }

  /* Nový obsah: změřit hned před vykreslením, ať text neproblikne velký. */
  useLayoutEffect(() => {
    fitRef.current()
  }, [key])

  useEffect(() => {
    const b = box.current
    const el = inner.current
    if (!b || !el) return

    let raf = 0
    const schedule = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        fitRef.current()
      })
    }

    // Box má rozměr daný kartou, ne textem — měření tu smyčku nespustí.
    const ro = new ResizeObserver(schedule)
    ro.observe(b)
    // Úpravy textu na místě (Studio) — jen obsah, ne naše styly.
    const mo = new MutationObserver(schedule)
    mo.observe(el, { childList: true, characterData: true, subtree: true })

    const fonts = typeof document !== "undefined" ? document.fonts : undefined
    let alive = true
    fonts?.ready.then(() => {
      if (alive) schedule()
    })
    fonts?.addEventListener?.("loadingdone", schedule)

    return () => {
      alive = false
      if (raf) cancelAnimationFrame(raf)
      ro.disconnect()
      mo.disconnect()
      fonts?.removeEventListener?.("loadingdone", schedule)
    }
  }, [box, inner])
}
