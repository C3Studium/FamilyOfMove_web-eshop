"use client"

import { useEffect, useState, type RefObject } from "react"

/**
 * Vysunovací panel (košík, rychlý vstup, FAQ): při otevření se nejdřív
 * odkryje (`mounted`) a o dva snímky později dostane `on`, aby CSS přechod
 * měl z čeho jet; při zavření `on` zmizí hned a panel se skryje po dojezdu.
 */
export function usePresence(active: boolean, ms = 500) {
  const [mounted, setMounted] = useState(active)
  const [on, setOn] = useState(active)

  useEffect(() => {
    if (active) {
      setMounted(true)
      let second = 0
      const first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => setOn(true))
      })
      return () => {
        cancelAnimationFrame(first)
        cancelAnimationFrame(second)
      }
    }
    setOn(false)
    const timer = window.setTimeout(() => setMounted(false), ms)
    return () => window.clearTimeout(timer)
  }, [active, ms])

  return { mounted, on }
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'

/** Tab v otevřeném modálním okně krouží uvnitř něj. */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return
      const root = ref.current
      if (!root) return
      const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement
      )
      if (!items.length) return
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      } else if (!root.contains(document.activeElement)) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [ref, active])
}
