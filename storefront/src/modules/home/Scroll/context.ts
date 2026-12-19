"use client"

import type { MotionValue } from "framer-motion"
import { createContext, useContext } from "react"

/**
 * Sdílený stav „jedné souvislé úvodní stránky" (HomeStage → Chapter → sekce).
 *
 * - `pin`: zapnuté předávky (desktop / tablet na šířku, bez omezení pohybu).
 *   Jinak se sekce jen skládají pod sebe jako dřív.
 * - kapitoly se registrují kvůli tónu scény v pozadí (světlá ↔ tmavá).
 */

/** "auto" = podle vzhledu webu (světlý / tmavý), ostatní pevně. */
export type Tone = "light" | "dark" | "auto"

export type ChapterEntry = {
  el: HTMLElement
  tone: Tone
  /** 0 = sekce ještě neodchází, 1 = je pryč (předala místo další). */
  exit: MotionValue<number>
}

export type StageCtx = {
  pin: boolean
  /** Výška podržení jedné předávky v px (stejná pro všechny kapitoly). */
  hold: number
  /** Výška okna v px — jen pro režim `pin` (desktop), na telefonu se nepoužívá. */
  vh: number
  register(entry: ChapterEntry): () => void
  /** Průběh vodorovné jízdy mezi kapitolami (0–1, Pan.tsx) — scéna se posune doleva. */
  pan: MotionValue<number>
}

export const StageContext = createContext<StageCtx | null>(null)
export const useHomeStage = () => useContext(StageContext)

export type ChapterCtx = {
  /** Sekce je schovaná pod další nebo mimo obraz (ref, bez překreslení). Stav: `useChapterOff()`. */
  offRef: { current: boolean }
  /** Vodorovný úsek (Aktivity): 0–1 podle svislého scrollu, jen když `trackOn`. */
  track: MotionValue<number>
  trackOn: boolean
  /** Sekce řekne, kolik px vodorovného posunu má (0 = žádný úsek). */
  setTrack(px: number): void
  /** Doscrolluje stránku tak, aby vodorovný úsek stál na `f` (0–1). */
  seekTrack(f: number, immediate?: boolean): void
  /** `scrollY`, při kterém je vlastní úsek na `f` (0–1); NaN mimo režim pin. */
  trackY(f: number): number
  /** Nástup: `enter="pan"` 0 = ještě vpravo mimo obraz, 1 = dojela; `enter="rise"` 1 = příjezd i úvod dohrané. Jinak vždy 1. */
  panIn: MotionValue<number>
  /**
   * Horní hrana obsahu kapitoly v okně (px), počítaná ze sdílené geometrie
   * (motion/scroll-geometry) — bez `getBoundingClientRect` ve snímku scrollu.
   * Sticky obsah: zdola přijede, nahoře stojí na `--top`, na konci ho obal pustí.
   * Transformace odchodu (zmenšení, posun) nezahrnuje.
   */
  viewTop: MotionValue<number>
  /** Obsah kapitoly (`.inner`) — kotva pro `offsetWithin`. */
  innerRef: { current: HTMLDivElement | null }
}

export const ChapterContext = createContext<ChapterCtx | null>(null)
export const useChapter = () => useContext(ChapterContext)

/**
 * Sekce je schovaná pod další nebo mimo obraz — smyčky mají stát.
 * Vlastní kontext: přepnutí překreslí jen sekce, které ho čtou (hero, aktivity),
 * ne všechny, které používají `useChapter()` (dřív při každém příjezdu sekce).
 */
export const ChapterOffContext = createContext(false)
export const useChapterOff = () => useContext(ChapterOffContext)

/** Událost (bublá) po schování / ukázání obsahu kapitoly — Chapter podle ní přepne `off`. */
export const HIDE_EVENT = "fom:hidden"

/**
 * Schová / ukáže obsah kapitoly (`visibility`) a dá vědět její kapitole:
 * schovaná sekce (ještě nepřetřená, nebo přetřená další) je `off`, smyčky stojí.
 */
export function setHidden(el: HTMLElement, hidden: boolean) {
  const v = hidden ? "hidden" : ""
  if (el.style.visibility === v) return
  el.style.visibility = v
  el.dispatchEvent(new Event(HIDE_EVENT, { bubbles: true }))
}
