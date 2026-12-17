"use client"

import { atRest, onRest } from "@/fx/rest"
import { useMotionValueEvent } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { type RefObject, useEffect, useRef } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { follow, tick, type TickHandle } from "@/motion/ticker"

import { useChapterOff } from "../Scroll/context"

/**
 * Nekonečný pás log (Psali o nás, Naši sponzoři), který jede podle scrollu.
 *
 * `dir` 1 = doleva, −1 = doprava. Při scrollu dolů jede každá řada svým
 * směrem, při scrollu nahoru se obě otočí — plynule (rychlost dojede na nulu
 * a rozjede se opačně, žádný skok). Scroll pás krátce popožene. Pod myší
 * nebo s fokusem uvnitř pás zastaví, ať jde logo trefit.
 *
 * Pás (`belt`) nese `data-copies` = kolikrát je v něm táž sada; posun se
 * točí v délce jedné sady, takže švy nejsou vidět.
 *
 * Výkon: posun je jedna Web Animation (jen `transform`), kterou počítá
 * grafika — hlavní vlákno kvůli jedoucímu pásu nedělá nic. Společné hodiny
 * (motion/ticker) běží jen chvíli, když se mění rychlost (`playbackRate`),
 * a pak usnou. Mimo obraz nebo v kapitole schované pod jinou pás stojí:
 * sekce čísel leží přišpendlená pod hero od začátku, takže IntersectionObserver
 * sám nestačí — pás tam dřív jel 60× za vteřinu, aniž ho kdo viděl.
 */

/** Kolik sad má animace do zásoby; začíná uprostřed, aby šlo jet i pozpátku. */
const LAPS = 100_000

export function useLogoBelt(
  deck: RefObject<HTMLElement | null>,
  belt: RefObject<HTMLElement | null>,
  { dir, speed = 30 }: { dir: 1 | -1; speed?: number }
) {
  const reduced = useSiteReducedMotion()
  const chapterOff = useChapterOff()
  const scrollY = usePageScrollY()
  /** 1 = scroll dolů (nebo zatím žádný), −1 = nahoru */
  const scrollDir = useRef(1)
  /** popostrčení od scrollu, vyhasíná */
  const kick = useRef(0)
  const lastY = useRef<number | null>(null)
  const handle = useRef<TickHandle | null>(null)
  const offRef = useRef(chapterOff)
  const syncRef = useRef<(() => void) | null>(null)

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
    offRef.current = chapterOff
    syncRef.current?.()
  }, [chapterOff])

  useEffect(() => {
    const dk = deck.current
    const bl = belt.current
    if (!dk || !bl || reduced) return

    /** rychlost v násobcích `speed`: kladná = doleva */
    let v = dir as number
    let applied = v
    let unit = 0
    let held = false
    let inView = false
    let anim: Animation | null = null

    const build = () => {
      const copies = Number(bl.dataset.copies) || 1
      const gap = parseFloat(getComputedStyle(bl).columnGap) || 0
      const next = (bl.scrollWidth + gap) / copies
      if (!(next > 0) || Math.abs(next - unit) < 0.5) return
      // nová délka sady (písmo, okno): pás pokračuje ze stejného místa sady
      const old = anim?.effect?.getComputedTiming().progress ?? 0
      anim?.cancel()
      unit = next
      const lap = (unit / speed) * 1000
      anim = bl.animate([{ transform: "translate3d(0, 0, 0)" }, { transform: `translate3d(${-unit}px, 0, 0)` }], {
        duration: lap,
        iterations: LAPS,
      })
      anim.currentTime = lap * (LAPS / 2 + old)
      anim.playbackRate = applied
      sync()
    }

    const shown = () => inView && !offRef.current && !atRest()
    const sync = () => {
      if (!anim) return
      if (shown()) {
        if (anim.playState !== "running") anim.play()
        h.wake()
      } else {
        if (anim.playState === "running") anim.pause()
        h.sleep()
      }
    }

    // Rychlost stačí měnit 24× za vteřinu (pruh „film"); posun sám je plynulý.
    const h = tick(
      (_, dt) => {
        if (!shown()) return false
        kick.current *= 1 - follow(0.04, dt)
        if (kick.current < 0.01) kick.current = 0
        const target = held ? 0 : dir * scrollDir.current * (1 + kick.current)
        v += (target - v) * follow(0.06, dt)
        const done = !kick.current && Math.abs(target - v) < 0.01
        if (done) v = target
        // každá změna znovu předá animaci grafice — drobné vynechat
        if (anim && (done ? applied !== v : Math.abs(v - applied) > 0.04)) {
          applied = v
          anim.updatePlaybackRate(v)
        }
        return !done
      },
      { lane: "film", awake: false }
    )
    handle.current = h

    const io = new IntersectionObserver(
      ([e]) => {
        inView = e?.isIntersecting ?? false
        sync()
      },
      { rootMargin: "120px 0px" }
    )
    io.observe(dk)

    build()
    const ro = new ResizeObserver(build)
    ro.observe(bl)
    syncRef.current = sync
    const offRest = onRest(sync)

    const hold = () => {
      held = true
      h.wake()
    }
    const release = () => {
      held = dk.matches(":hover") || dk.contains(document.activeElement)
      h.wake()
    }
    dk.addEventListener("pointerenter", hold)
    dk.addEventListener("pointerleave", release)
    dk.addEventListener("focusin", hold)
    const blur = () => requestAnimationFrame(release)
    dk.addEventListener("focusout", blur)

    return () => {
      h.stop()
      offRest()
      handle.current = null
      syncRef.current = null
      io.disconnect()
      ro.disconnect()
      anim?.cancel()
      dk.removeEventListener("pointerenter", hold)
      dk.removeEventListener("pointerleave", release)
      dk.removeEventListener("focusin", hold)
      dk.removeEventListener("focusout", blur)
    }
  }, [deck, belt, dir, speed, reduced])
}
