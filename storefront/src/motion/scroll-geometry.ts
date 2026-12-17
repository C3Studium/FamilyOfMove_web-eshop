"use client"

/**
 * Poloha prvků na stránce — změřená při změně rozvržení, nikdy ve snímku scrollu.
 *
 * `useScroll({ target })` z framer-motion měří cíl v každém snímku scrollu
 * (projde řetěz `offsetParent`, přečte `scrollHeight` / `clientHeight`). Když
 * mezitím něco zapsalo styl, prohlížeč musí rozvržení přepočítat hned — na
 * úvodní stránce to bylo 13 cílů a na slabém stroji ~0,8 s vynuceného
 * přepočtu za jeden průjezd stránkou (měřeno 12. 12. 2026, 6× CPU v Edge).
 *
 * Tady se poloha změří jednou (a znovu, když se změní velikost stránky, okna
 * nebo prvku) a průběh je pak jen aritmetika nad `scrollY`. Měří se stejně
 * jako framer (`offsetTop` po řetězu), takže transformace se nepočítají —
 * stejné chování, jen bez měření ve snímku.
 */
import { frame, useMotionValue, type MotionValue } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { type DependencyList, type RefObject, useEffect } from "react"

export type DocGeo = {
  /** horní hrana v souřadnicích stránky (px od začátku dokumentu) */
  top: number
  height: number
  /** výška okna (clientHeight, ne innerHeight — lišta Safari) */
  vh: number
}

type Entry = { geo: DocGeo; fns: Set<(g: DocGeo) => void> }

const tracked = new Map<Element, Entry>()
let ro: ResizeObserver | null = null
let queued = false
let vh = 0
let vw = 0

/** Šířka okna bez měření ve snímku (čtení po zápisu stylu = vynucený přepočet). */
export const viewportWidth = () => vw || (vw = document.documentElement.clientWidth)

function docTop(el: HTMLElement) {
  let y = 0
  for (let n: HTMLElement | null = el; n; n = n.offsetParent as HTMLElement | null) y += n.offsetTop
  return y
}

function measureAll() {
  queued = false
  vh = document.documentElement.clientHeight
  vw = document.documentElement.clientWidth
  // Nejdřív všechna čtení, pak všechna oznámení (ta smí zapisovat).
  const changed: Entry[] = []
  tracked.forEach((e, el) => {
    const h = el as HTMLElement
    const top = docTop(h)
    const height = h.offsetHeight
    if (top !== e.geo.top || height !== e.geo.height || vh !== e.geo.vh) {
      e.geo = { top, height, vh }
      changed.push(e)
    }
  })
  changed.forEach((e) => e.fns.forEach((fn) => fn(e.geo)))
}

/** Přeměřit všechno na začátku příštího snímku (fáze čtení, před zápisy). */
export function remeasure() {
  if (queued || typeof window === "undefined") return
  queued = true
  frame.read(measureAll)
}

function setup() {
  if (ro || typeof window === "undefined") return
  // Změna výšky stránky = něco nad prvkem mohlo poskočit.
  ro = new ResizeObserver(remeasure)
  ro.observe(document.body)
  window.addEventListener("resize", remeasure)
  document.fonts?.ready.then(remeasure).catch(() => {})
}

/** Sledovat polohu prvku. `fn` dostane geometrii hned a pak při každé změně. */
export function trackGeo(el: Element, fn: (g: DocGeo) => void): () => void {
  setup()
  let e = tracked.get(el)
  if (!e) {
    const h = el as HTMLElement
    vh = document.documentElement.clientHeight
    e = { geo: { top: docTop(h), height: h.offsetHeight, vh }, fns: new Set() }
    tracked.set(el, e)
    ro?.observe(el)
  }
  e.fns.add(fn)
  fn(e.geo)
  return () => {
    const cur = tracked.get(el)
    if (!cur) return
    cur.fns.delete(fn)
    if (!cur.fns.size) {
      tracked.delete(el)
      ro?.unobserve(el)
    }
  }
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v)

/**
 * Průběh 0–1 podle scrollu stránky mezi dvěma polohami `scrollY` (od – do),
 * které `range` spočítá z geometrie prvku. Náhrada `useScroll({ target, offset })`:
 *
 *   offset ["start 100px", "end 100px"]  →  (g) => [g.top - 100, g.top + g.height - 100]
 *   offset ["end end", "end start"]      →  (g) => [g.top + g.height - g.vh, g.top + g.height]
 *   offset ["start start", "end end"]    →  (g) => [g.top, g.top + g.height - g.vh]
 */
export function useDocProgress(
  ref: RefObject<Element | null>,
  range: (g: DocGeo) => [number, number],
  deps: DependencyList
): MotionValue<number> {
  const scrollY = usePageScrollY()
  const progress = useMotionValue(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let y0 = 0
    let y1 = 1
    const update = () => {
      const y = scrollY.get()
      progress.set(y1 > y0 ? clamp01((y - y0) / (y1 - y0)) : y >= y1 ? 1 : 0)
    }
    const offGeo = trackGeo(el, (g) => {
      ;[y0, y1] = range(g)
      update()
    })
    const offScroll = scrollY.on("change", update)
    return () => {
      offGeo()
      offScroll()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, scrollY, progress, ...deps])
  return progress
}

/**
 * Svislý odstup prvku od předka (px) po řetězu `offsetParent` — stálý i uvnitř
 * sticky obsahu (oba nesou stejný sticky posun). Když předek v řetězu není
 * (není `offsetParent`), rozdíl obdélníků. Volat při změně rozvržení, ne ve snímku.
 */
export function offsetWithin(el: HTMLElement, ancestor: HTMLElement): number {
  let y = 0
  for (let n: HTMLElement | null = el; n && n !== ancestor; n = n.offsetParent as HTMLElement | null) {
    if (!n.offsetParent && n !== ancestor) return el.getBoundingClientRect().top - ancestor.getBoundingClientRect().top
    y += n.offsetTop
  }
  return y
}
