"use client"

import { createContext, useContext, type MouseEvent } from "react"

import type { ActivityKey } from "./activities"
import type { ChromeData, Panel } from "./types"

export type ChromeContextValue = {
  data: ChromeData
  /** Otevřené okno, nebo `null`. */
  open: Panel | null
  show: (panel: Panel, opener?: HTMLElement | null) => void
  /** `now` = bez dojezdu, `focus: false` = nevracet fokus na otvírač. */
  hide: (options?: { now?: boolean; focus?: boolean }) => void
  toggle: (panel: Panel, opener?: HTMLElement | null) => void
  /** Aktivita v okně `activity`. */
  activity: ActivityKey
  /** Otevře okno aktivity (dělá to i každý klik na `[data-activity]`). */
  showActivity: (key: ActivityKey, opener?: HTMLElement | null) => void
  toast: (message: string) => void
  countryCode: string
  /** Jsme na úvodní stránce (kotvy `#…` se tu jen dojedou). */
  isHome: boolean
  /** Cesta chromu → adresa: `/store` → `/cz/store`, `#aktivity` → `/cz#aktivity`. */
  href: (path: string) => string
  /** Klik na odkaz chromu: zavře okno, kotvu na úvodní stránce dojede, jinak přejde. */
  follow: (event: MouseEvent<HTMLAnchorElement>, path: string) => void
}

export const ChromeContext = createContext<ChromeContextValue | null>(null)

export const useChrome = (): ChromeContextValue => {
  const value = useContext(ChromeContext)
  if (!value) throw new Error("useChrome must be used inside <ChromeProvider>")
  return value
}
