"use client"

import { useEffect, type RefObject } from "react"

import { jolt, mayIdle, shatter } from "./glitch"

/**
 * Sekce s hierarchií glitchů (pravidla v `./glitch`). Uvnitř `ref` se čtou atributy:
 *
 *   data-glitch="focus"   prvek, který se rozpadne při najetí / fokusu
 *                         (díly `data-glitch-part` cuknou každý zvlášť)
 *   data-glitch="echo"    velké písmo — ozve se po focus a vzácně samo v klidu
 *   data-glitch="dust"    drobnosti — dozvuk a občasné cuknutí v klidu
 *
 * Kaskáda po najetí: focus hned → echo za 100 ms → 1–2× dust za 190 ms.
 * Volnoběh jen dokud je sekce aspoň ze třetiny vidět a `mayIdle` dovolí.
 */
export function useGlitchScope(ref: RefObject<HTMLElement | null>, enabled = true) {
  useEffect(() => {
    const root = ref.current
    if (!root || !enabled) return

    const timers = new Set<number>()
    const later = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        timers.delete(id)
        fn()
      }, ms)
      timers.add(id)
    }
    const all = (tier: string) =>
      Array.from(root.querySelectorAll<HTMLElement>(`[data-glitch="${tier}"]`)).filter(
        (el) => el.offsetParent !== null || getComputedStyle(el).position === "fixed"
      )
    const pick = <T,>(list: T[]) => list[(Math.random() * list.length) | 0]

    let current: Element | null = null
    const lastHit = new WeakMap<Element, number>()

    const cascade = (target: Element) => {
      const now = performance.now()
      if (now - (lastHit.get(target) ?? 0) < 900) return
      lastHit.set(target, now)
      shatter(target, Array.from(target.querySelectorAll("[data-glitch-part]")))
      const echo = all("echo")
      if (echo.length) later(() => jolt(pick(echo), "echo"), 100)
      const dust = all("dust")
      for (let i = 0; i < Math.min(2, dust.length); i++) {
        later(() => jolt(pick(dust), "dust"), 190 + i * 70)
      }
    }

    const onOver = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return
      const target = (event.target as Element | null)?.closest('[data-glitch="focus"]')
      if (!target || !root.contains(target) || target === current) return
      current = target
      cascade(target)
    }
    const onOut = (event: PointerEvent) => {
      if (!current) return
      const to = event.relatedTarget as Node | null
      if (!to || !current.contains(to)) current = null
    }
    const onFocus = (event: FocusEvent) => {
      const target = (event.target as Element | null)?.closest('[data-glitch="focus"]')
      if (target && target.matches(":focus-visible")) cascade(target)
    }

    root.addEventListener("pointerover", onOver, { passive: true })
    root.addEventListener("pointerout", onOut, { passive: true })
    root.addEventListener("focusin", onFocus)

    /* Volnoběh: jen ve viditelné sekci, o povolení rozhoduje `mayIdle`. */
    let visible = false
    let idle = 0
    const tick = () => {
      idle = window.setTimeout(tick, 1100 + Math.random() * 900)
      if (!visible || current) return
      const echo = all("echo")
      const dust = all("dust")
      if (echo.length && Math.random() < 0.4 && mayIdle("echo")) jolt(pick(echo), "echo")
      else if (dust.length && mayIdle("dust")) jolt(pick(dust), "dust")
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting
        if (visible && !idle) idle = window.setTimeout(tick, 1600)
        if (!visible && idle) {
          window.clearTimeout(idle)
          idle = 0
        }
      },
      { threshold: 0.35 }
    )
    io.observe(root)

    return () => {
      io.disconnect()
      window.clearTimeout(idle)
      timers.forEach((id) => window.clearTimeout(id))
      root.removeEventListener("pointerover", onOver)
      root.removeEventListener("pointerout", onOut)
      root.removeEventListener("focusin", onFocus)
    }
  }, [ref, enabled])
}
