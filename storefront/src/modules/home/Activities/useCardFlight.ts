"use client"

import type { MotionValue } from "framer-motion"
import { type RefObject, useEffect } from "react"

import { sfx } from "@/motion/sound/engine"

/**
 * Karty aktivit doskáčou na místo (vodorovná jízda z týmu, Scroll/Pan.tsx).
 *
 * Sekce přijede zprava; karty za ní zaostávají a doletí každá po vlastní
 * balistické dráze jako parkourový skok — rozběh zespodu, oblouk nahoru,
 * dopad (karta se při něm krátce promáčkne). Za každou kartou se kreslí
 * přerušovaná dráha skoku (žlutá), která po dopadu vybledne.
 *
 * Texty sekce (`[data-pan-text="pořadí"]`: štítek, nadpis, popis, šipky,
 * trasa, boční nápis) přijedou po sobě: hlavička před kartami, trasa
 * a boční nápis až po nich (`TEXT_AT`).
 *
 * `panIn` = průběh celého nástupu: jízda zprava (~do 0,47) a pak úsek, kdy
 * sekce stojí (Scroll/Pan.tsx, PAN_INTRO) — karty skáčou až do stojící
 * sekce a řada karet se rozjede teprve po dopadu všeho.
 *
 * Všechno je funkce průběhu `panIn` (scroll), takže zpátky letí karty
 * stejnou cestou. Píše jen `translate` / `rotate` na položky řady (karta
 * sama má vlastní transformace) a `d` cest v SVG.
 */

// Pořadí (klient 4. 12. 2026): nejdřív texty hlavičky, pak karty, pak
// trasa pod nimi a nakonec velký boční nápis „Aktivity".
// Hlavička dojede s jízdou (do ~0,48), karty skáčou do stojící sekce,
// poslední dopadne ~0,94; boční nápis dojede v 1.
const START = 0.4
const STAGGER = 0.07
const DUR = 0.26
const FADE = 0.1
/**
 * Texty podle `data-pan-text`: [začátek, délka, odkud] v průběhu jízdy.
 * 0–3 štítek, nadpis, popis, šipky (zprava, po sobě) · 4 trasa (zespodu,
 * po kartách) · 5 boční nápis (zprava, úplně poslední).
 */
const TEXT_AT: [number, number, "x" | "y"][] = [
  [0.06, 0.3, "x"],
  [0.1, 0.3, "x"],
  [0.14, 0.3, "x"],
  [0.18, 0.3, "x"],
  [0.8, 0.14, "y"],
  [0.86, 0.14, "x"],
]

type Geo = { bx: number; by: number; dx: number; dy: number; arc: number; rot: number; spin: number }

const clamp = (v: number) => Math.max(0, Math.min(1, v))
const outX = (k: number) => 1 - Math.pow(1 - k, 1.6)

/** Odsazení karty od jejího místa v čase skoku `k` (0 = rozběh, 1 = dopad). */
function at(g: Geo, k: number) {
  return {
    x: g.dx * (1 - outX(k)),
    y: g.dy * (1 - k) - g.arc * 4 * k * (1 - k),
    r: g.rot * (1 - k) + g.spin * Math.sin(Math.PI * k),
  }
}

export function useCardFlight({
  panIn,
  on,
  pinRef,
  trackRef,
  arcsRef,
}: {
  panIn: MotionValue<number> | undefined
  on: boolean
  pinRef: RefObject<HTMLElement | null>
  trackRef: RefObject<HTMLElement | null>
  arcsRef: RefObject<SVGSVGElement | null>
}) {
  useEffect(() => {
    const pin = pinRef.current
    const track = trackRef.current
    const svg = arcsRef.current
    if (!on || !panIn || !pin || !track || !svg) return
    const slots = Array.from(track.children) as HTMLElement[]
    if (!slots.length) return

    const NS = "http://www.w3.org/2000/svg"
    const paths = slots.map(() => {
      const p = document.createElementNS(NS, "path")
      svg.appendChild(p)
      return p
    })

    // texty: [prvek, pořadí]
    const texts = Array.from(pin.querySelectorAll<HTMLElement>("[data-pan-text]")).map(
      (el) => [el, Number(el.dataset.panText) || 0] as const
    )
    let textW = 0

    let geo: Geo[] = []
    const landed = slots.map(() => true)

    const measure = () => {
      slots.forEach((s) => {
        s.style.translate = ""
        s.style.rotate = ""
      })
      // Míry bez transformací sekce (jede zrovna do strany a zmenšuje se).
      const W = pin.offsetWidth
      const H = pin.offsetHeight
      textW = W
      let ox = 0
      let oy = 0
      for (let el: HTMLElement | null = track; el && el !== pin; el = el.offsetParent as HTMLElement | null) {
        ox += el.offsetLeft
        oy += el.offsetTop
      }
      geo = slots.map((s, i) => ({
        bx: ox + s.offsetLeft + s.offsetWidth / 2,
        by: oy + s.offsetTop + s.offsetHeight,
        dx: W * (0.22 + 0.05 * i),
        dy: H * 0.12,
        arc: H * (0.11 + 0.025 * (i % 3)),
        rot: i % 2 ? 8 : -10,
        spin: i % 2 ? -5 : 6,
      }))
    }

    const paint = (p: number) => {
      texts.forEach(([el, j]) => {
        const [from, dur, axis] = TEXT_AT[Math.min(j, TEXT_AT.length - 1)]
        const k = clamp((p - from) / dur)
        if (k >= 1) {
          el.style.translate = ""
          el.style.opacity = ""
          return
        }
        const e = 1 - Math.pow(1 - k, 3)
        el.style.translate =
          axis === "y"
            ? `0 ${(56 * (1 - e)).toFixed(1)}px`
            : `${(textW * (j === 5 ? 0.18 : 0.3 + 0.06 * j) * (1 - e)).toFixed(1)}px 0`
        el.style.opacity = (k <= 0 ? 0 : e).toFixed(3)
      })
      slots.forEach((s, i) => {
        const g = geo[i]
        if (!g) return
        const a = START + i * STAGGER
        const k = clamp((p - a) / DUR)
        const o = at(g, k)
        s.style.translate = k >= 1 ? "" : `${o.x.toFixed(1)}px ${o.y.toFixed(1)}px`
        s.style.rotate = k >= 1 ? "" : `${o.r.toFixed(2)}deg`

        // dopad (jen při jízdě dopředu): karta se promáčkne
        if (k >= 1 && !landed[i]) {
          landed[i] = true
          sfx.slap(0.55, (g.bx / Math.max(1, pin.offsetWidth)) * 2 - 1)
          const card = s.firstElementChild as HTMLElement | null
          card?.animate(
            [{ scale: "1 1" }, { scale: "1.035 0.95", offset: 0.35 }, { scale: "0.99 1.015", offset: 0.7 }, { scale: "1 1" }],
            { duration: 320, easing: "ease-out" }
          )
        } else if (k < 1) landed[i] = false

        // dráha skoku: od rozběhu po aktuální polohu, po dopadu vybledne
        const path = paths[i]
        const fade = k < 1 ? (k > 0 ? 1 : 0) : 1 - clamp((p - a - DUR) / FADE)
        path.style.opacity = fade.toFixed(3)
        if (fade <= 0) return
        const n = Math.max(2, Math.ceil(28 * k))
        let d = ""
        for (let j = 0; j <= n; j++) {
          const q = at(g, (k * j) / n)
          d += `${j ? "L" : "M"}${(g.bx + q.x).toFixed(1)} ${(g.by + q.y - 6).toFixed(1)}`
        }
        path.setAttribute("d", d)
      })
    }

    measure()
    paint(panIn.get())
    const off = panIn.on("change", paint)
    const ro = new ResizeObserver(() => {
      measure()
      paint(panIn.get())
    })
    ro.observe(pin)
    return () => {
      off()
      ro.disconnect()
      paths.forEach((p) => p.remove())
      texts.forEach(([el]) => {
        el.style.translate = ""
        el.style.opacity = ""
      })
      slots.forEach((s) => {
        s.style.translate = ""
        s.style.rotate = ""
      })
    }
  }, [on, panIn, pinRef, trackRef, arcsRef])
}
