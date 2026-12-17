"use client"

import { useEffect, type RefObject } from "react"

/**
 * Kdo scrolluje dál, nečeká (klient 17. 12. 2026) — platí pro nástup
 * nástěnky na všech rozměrech:
 * - do poloviny průchodu běží nástup normálně (kdo zastaví, uvidí ho celý);
 * - za polovinou se zbytek zrychluje, ve třech čtvrtinách už RUSH_MAX×;
 * - nikdy zpátky nezpomalí; nekonečné smyčky (volnoběh) se neurychlují.
 *
 * „Průchod" = dráha přišpendlené nástěnky (telefon naležato, `usePhonePin`),
 * takt lidí scrollem (desktop, `useTeamWall`), jinde kolik ze sekce už
 * odjelo nad horní hranu okna (`usePassRush`).
 */
export const RUSH_FROM = 0.5
export const RUSH_FULL = 0.75
export const RUSH_MAX = 5

/** Rychlost pro průchod `p` (0–1): 1 do poloviny, pak lineárně až RUSH_MAX. */
export const rushOf = (p: number) =>
  p <= RUSH_FROM ? 1 : 1 + (RUSH_MAX - 1) * Math.min(1, (p - RUSH_FROM) / (RUSH_FULL - RUSH_FROM))

/** Zrychlí běžící (a čekající) konečné animace uvnitř `root` na `rate`. */
export function hurryAnimations(root: Element, rate: number) {
  if (rate <= 1) return
  for (const a of root.getAnimations({ subtree: true })) {
    if (a.playState === "finished" || a.playbackRate >= rate) continue
    const timing = a.effect?.getComputedTiming()
    if (!timing || timing.iterations === Infinity) continue
    a.updatePlaybackRate(rate)
  }
}

/**
 * Rozměry bez přišpendlení (telefon a tablet na výšku, mřížka): průchod =
 * podíl sekce, který už odjel nad horní hranu okna. Přišpendlené režimy
 * (`skip()` = ano) si zrychlují samy.
 */
export function usePassRush(
  rootRef: RefObject<HTMLElement | null>,
  wallRef: RefObject<HTMLElement | null>,
  skip: () => boolean
) {
  useEffect(() => {
    const root = rootRef.current
    const wall = wallRef.current
    if (!root || !wall) return
    let raf = 0
    let rush = 1
    const update = () => {
      raf = 0
      if (skip()) return
      const r = root.getBoundingClientRect()
      if (r.height <= 0) return
      const p = Math.min(1, Math.max(0, -r.top / r.height))
      rush = Math.max(rush, rushOf(p))
      hurryAnimations(wall, rush)
    }
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update)
    }
    window.addEventListener("scroll", schedule, { passive: true })
    return () => {
      window.removeEventListener("scroll", schedule)
      if (raf) cancelAnimationFrame(raf)
    }
    // `skip` čte jen aktuální stav (matchMedia / data-atribut) — stačí při připojení.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootRef, wallRef])
}
