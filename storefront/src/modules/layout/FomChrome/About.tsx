"use client"

import dynamic from "next/dynamic"
import { useEffect } from "react"

import { useChrome } from "./context"
import { usePresence } from "./hooks"

/* Okno „O nás" (scéna s kartami týmu) se stahuje až při prvním otevření —
   hlavička ho přednačte při najetí na odkaz (`preloadAbout`). */
const load = () => import("@modules/about/AboutOverlay")
const AboutOverlay = dynamic(load, { ssr: false })

export const preloadAbout = () => {
  void load()
}

/** Panel chromu `about`: dokud je otevřený (a po dobu dojezdu), visí v DOM. */
export default function About() {
  const { open, hide } = useChrome()
  const isOpen = open === "about"
  // Kód okna stáhnout a zkompilovat v klidu po načtení stránky — první otevření
  // pak nečeká na síť ani na kompilaci (dřív jen při najetí na odkaz).
  useEffect(() => {
    let idle = 0
    const t = window.setTimeout(() => {
      const ric = window.requestIdleCallback
      if (ric) idle = ric(preloadAbout, { timeout: 4000 })
      else preloadAbout()
    }, 3500)
    return () => {
      window.clearTimeout(t)
      if (idle) window.cancelIdleCallback?.(idle)
    }
  }, [])
  const { mounted, on } = usePresence(isOpen, 450)
  if (!mounted) return null
  return <AboutOverlay active={isOpen} on={on} onClose={() => hide()} />
}
