"use client"

import { useEffect, type RefObject } from "react"

import { hurryAnimations, rushOf } from "./rush"

// Telefon naležato (stejná podmínka jako SCSS h(phs)): sekce je dráha
// ~250svh a .wall je na ní přilepený (sticky). Nástěnka bývá vyšší než
// prostor mezi lištami, takže ji podle průchodu dráhou posouváme nahoru —
// nejdřív nadpis a první řada, na konci druhá řada; poslední čtvrtina dráhy
// drží konec, ať doběhne animace lístečků. Svislý nápis jede pomaleji, jen
// o kolik je sám delší než okno — zůstává vidět po celou dobu. Výšky jen
// z rozměrů prvků (nikdy z innerHeight).
const QUERY = "(min-width: 480px) and (max-height: 520px) and (orientation: landscape)"
const PAN_END = 0.72


export function usePhonePin(
  rootRef: RefObject<HTMLElement | null>,
  wallRef: RefObject<HTMLElement | null>
) {
  useEffect(() => {
    const root = rootRef.current
    const wall = wallRef.current
    const inner = wall?.querySelector<HTMLElement>("[data-pin-inner]")
    const side = wall?.querySelector<HTMLElement>("[data-pin-side]")
    const word = side?.firstElementChild as HTMLElement | null | undefined
    if (!root || !wall || !inner) return

    const mq = window.matchMedia(QUERY)
    let raf = 0
    let rush = 1

    // Za polovinou dráhy se zbytek nástupu zrychluje (rush.ts).
    const hurry = (p: number) => {
      rush = Math.max(rush, rushOf(p))
      hurryAnimations(wall, rush)
    }

    const clear = () => {
      inner.style.transform = ""
      if (side) side.style.transform = ""
    }

    const update = () => {
      raf = 0
      if (!mq.matches) return clear()
      const cs = getComputedStyle(wall)
      const avail =
        wall.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)
      const extra = inner.offsetHeight - avail
      const run = root.offsetHeight - wall.offsetHeight
      if (extra <= 0 || run <= 0) return clear()
      const p = Math.min(1, Math.max(0, -root.getBoundingClientRect().top / run))
      hurry(p)
      const t = Math.min(1, p / PAN_END)
      inner.style.transform = `translate3d(0, ${(-extra * t).toFixed(1)}px, 0)`
      if (side && word) {
        const own = Math.max(0, word.getBoundingClientRect().height - avail)
        side.style.transform = `translate3d(0, ${((extra - Math.min(own, extra)) * t).toFixed(1)}px, 0)`
      }
    }

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update)
    }

    update()
    window.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener("resize", schedule)
    mq.addEventListener("change", schedule)
    const ro = new ResizeObserver(schedule)
    ro.observe(inner)
    ro.observe(wall)

    return () => {
      window.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
      mq.removeEventListener("change", schedule)
      ro.disconnect()
      if (raf) cancelAnimationFrame(raf)
      clear()
    }
  }, [rootRef, wallRef])
}
