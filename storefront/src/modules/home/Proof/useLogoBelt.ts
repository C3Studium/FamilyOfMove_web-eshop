"use client"

import { useMotionValueEvent, useScroll } from "framer-motion"
import { type RefObject, useEffect, useRef } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { follow, tick, type TickHandle } from "@/motion/ticker"

/**
 * Nekonečný pás log (Psali o nás, Naši sponzoři), který jede podle scrollu.
 *
 * `dir` 1 = doleva, −1 = doprava. Při scrollu dolů jede každá řada svým
 * směrem, při scrollu nahoru se obě otočí — plynule (rychlost dojede na nulu
 * a rozjede se opačně, žádný skok). Scroll pás krátce popožene. Pod myší
 * nebo s fokusem uvnitř pás zastaví, ať jde logo trefit.
 *
 * Pás (`belt`) nese `data-copies` = kolikrát je v něm táž sada; posun se
 * točí v délce jedné sady, takže švy nejsou vidět. Běží na společných
 * hodinách (motion/ticker), jen když je řada na obrazovce.
 */
export function useLogoBelt(
  deck: RefObject<HTMLElement | null>,
  belt: RefObject<HTMLElement | null>,
  { dir, speed = 30 }: { dir: 1 | -1; speed?: number }
) {
  const reduced = useSiteReducedMotion()
  const { scrollY } = useScroll()
  /** 1 = scroll dolů (nebo zatím žádný), −1 = nahoru */
  const scrollDir = useRef(1)
  /** popostrčení od scrollu, vyhasíná */
  const kick = useRef(0)
  const lastY = useRef<number | null>(null)
  const handle = useRef<TickHandle | null>(null)

  useMotionValueEvent(scrollY, "change", (y) => {
    const prev = lastY.current
    lastY.current = y
    if (prev === null) return
    const d = y - prev
    if (Math.abs(d) < 0.5) return
    scrollDir.current = d > 0 ? 1 : -1
    kick.current = Math.min(5, kick.current + Math.abs(d) / 45)
    handle.current?.wake()
  })

  useEffect(() => {
    const dk = deck.current
    const bl = belt.current
    if (!dk || !bl || reduced) return

    let x = 0
    let v = dir * speed
    let unit = 0
    let held = false

    const measure = () => {
      const copies = Number(bl.dataset.copies) || 1
      const gap = parseFloat(getComputedStyle(bl).columnGap) || 0
      unit = (bl.scrollWidth + gap) / copies
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(bl)

    const hold = () => {
      held = true
    }
    const release = () => {
      held = dk.matches(":hover") || dk.contains(document.activeElement)
      if (!held) h.wake()
    }
    dk.addEventListener("pointerenter", hold)
    dk.addEventListener("pointerleave", release)
    dk.addEventListener("focusin", hold)
    const blur = () => requestAnimationFrame(release)
    dk.addEventListener("focusout", blur)

    const h = tick(
      (_, dt) => {
        kick.current *= 1 - follow(0.04, dt)
        const target = held ? 0 : dir * scrollDir.current * speed * (1 + kick.current)
        v += (target - v) * follow(0.06, dt)
        x -= (v * dt) / 1000
        if (unit > 0) {
          x %= unit
          if (x > 0) x -= unit
        }
        bl.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`
        // zastavený pod myší: spát, probudí ho odjetí myši nebo scroll
        return !(held && Math.abs(v) < 0.5)
      },
      { lane: "smooth", el: dk }
    )
    handle.current = h

    return () => {
      h.stop()
      handle.current = null
      ro.disconnect()
      dk.removeEventListener("pointerenter", hold)
      dk.removeEventListener("pointerleave", release)
      dk.removeEventListener("focusin", hold)
      dk.removeEventListener("focusout", blur)
      bl.style.transform = ""
    }
  }, [deck, belt, dir, speed, reduced])
}
