"use client"

import { cubicBezier, type MotionValue, useMotionValueEvent } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { useCallback, useEffect, useRef, type RefObject } from "react"

import { tornLine, type TornPoint } from "@/motion/tear"
import { EASE } from "@/motion/tokens"

import s from "./style.module.scss"

/**
 * Příchod kapitoly utržením předchozí (`<Chapter enter="tear">` u čísel,
 * předchozí kapitola má `exit="tear"` = jen stojí a dává scroll).
 *
 * Kapitola stojí na svém místě pod lištou už od začátku předávky (protiposun
 * `translate`, jako clona) a NAD předchozí. Předchozí sekci zakrývají dvě
 * její zmrazené kopie, takže na začátku se nic nezmění:
 *
 *   - utržený díl: karta `[data-tear-piece]` nad čarou `[data-tear-at]`
 *     (u hero velká fotka kousek nad „Přidej se"), nad celou kapitolou;
 *   - zbytek: pruh pod čarou a pravý sloupec (u hero „Kam dnes?" s 05 E-shop),
 *     uvnitř `[data-tear-under]` (panel čísel) těsně nad jeho pozadím —
 *     sekce, které se pak plácnou (useProofBeats), leží přes něj.
 *
 * Trhlina vede po čáře doleva → doprava a pak nahoru mezi kartou a sloupcem.
 * Na obou okrajích je bílé jádro papíru (nestejně široké, jako u skutečného
 * natržení). Díl se odlepí od levého dolního rohu (otáčí se kolem pravého
 * horního), pak se strhne nahoru a pryč — pod ním je pozadí nové kapitoly.
 *
 *   průběh příchodu (scroll předávky):
 *   0–6 %     prasklina, list se zachvěje, vyjde bílé jádro
 *   4–42 %    trhlina běží, díl se odlepuje od levého dolního rohu
 *   36–72 %   díl se strhne nahoru a pryč
 *   průběh kapitoly (`track`, takty sekcí):
 *   90–100 %  zbytek staré stránky se vytáhne zpod přilepených sekcí
 *
 * Vše `transform` / `clip-path` / `opacity`; kopie jsou zmrazené (plátna
 * se zkopírují jednou, CSS animace stojí).
 */

const inOut = cubicBezier(...EASE.inOut)
const seg = (a: number, b: number, v: number) => Math.max(0, Math.min(1, (v - a) / (b - a)))

/** Okraje trhliny: vodorovná část (po čáře) a svislá (mezi kartou a sloupcem). */
const H_LINE = tornLine(860412, 34, 1)
const V_LINE = tornLine(51877, 24, 1)
const AMP = 7

/** Deterministický šum 0–1 pro šířku bílého jádra. */
const noise = (i: number) => {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}

type Pt = readonly [number, number]

const poly = (pts: readonly Pt[]) => pts.map(([x, y]) => `${x.toFixed(1)}px ${y.toFixed(1)}px`).join(", ")
const svgPts = (pts: readonly Pt[]) => pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")

/** Trhlina v souřadnicích sekce: zleva po čáře `y` k `col`, pak nahoru nad horní okraj. */
function tearPath(col: number, y: number): { edge: Pt[]; split: number } {
  const h = H_LINE.map(([x, dy]: TornPoint) => [x * col, y + dy * AMP] as Pt)
  const v = V_LINE.slice(1).map(([t, dx]: TornPoint) => [col + dx * AMP, y - t * (y + 80)] as Pt)
  return { edge: [...h, ...v], split: h.length }
}

/** Bílé jádro papíru podél trhliny, odsazené na stranu `side` (+1 zbytek, −1 díl). */
function fiber(edge: Pt[], split: number, side: 1 | -1, min: number, spread: number, seed: number) {
  const inner = edge.map(([x, y], i) => {
    const w = min + spread * noise(i + seed)
    return (i < split ? [x, y + side * w] : [x + side * w, y]) as Pt
  })
  return svgPts([...edge, ...inner.reverse()])
}

type Parts = {
  lift: HTMLDivElement
  piece: HTMLElement
  rest: HTMLElement
  col: number
  y: number
}

function frozenCopy(section: HTMLElement, className: string, w: number) {
  const copy = section.cloneNode(true) as HTMLElement
  copy.removeAttribute("id")
  copy.querySelectorAll("[id]").forEach((el) => el.removeAttribute("id"))
  copy.setAttribute("aria-hidden", "true")
  copy.inert = true
  copy.classList.add(className)
  copy.style.width = `${w}px`
  return copy
}

function copyCanvases(from: HTMLElement, to: HTMLElement) {
  const oc = Array.from(from.querySelectorAll("canvas"))
  const cc = Array.from(to.querySelectorAll("canvas"))
  oc.forEach((o, i) => {
    const c = cc[i]
    if (!c || !o.width || !o.height) return
    c.width = o.width
    c.height = o.height
    c.getContext("2d")?.drawImage(o, 0, 0)
  })
}

function fiberSvg(w: number, h: number, points: string) {
  const ns = "http://www.w3.org/2000/svg"
  const svg = document.createElementNS(ns, "svg")
  svg.setAttribute("class", s.tearFiber)
  svg.setAttribute("width", String(w))
  svg.setAttribute("height", String(h))
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`)
  svg.setAttribute("aria-hidden", "true")
  const p = document.createElementNS(ns, "polygon")
  p.setAttribute("points", points)
  svg.appendChild(p)
  return svg
}

export function useTearIn({
  on,
  wrapRef,
  innerRef,
  top,
  vh,
  hold,
  track,
}: {
  on: boolean
  wrapRef: RefObject<HTMLDivElement | null>
  innerRef: RefObject<HTMLDivElement | null>
  /** Kde kapitola zastaví (px od horního okraje okna). */
  top: number
  vh: number
  /** Podržení předávky (px scrollu). */
  hold: number
  /** Průběh vlastních taktů kapitoly (0–1). */
  track: MotionValue<number>
}) {
  const scrollY = usePageScrollY()
  const geo = useRef({ doc: 0, start: 0 })
  const parts = useRef<Parts | null>(null)
  const prevRef = useRef<HTMLElement | null>(null)

  const measure = useCallback(() => {
    const wrap = wrapRef.current
    const prev = wrap?.previousElementSibling as HTMLElement | null
    if (!wrap || !prev) return
    prevRef.current = prev
    const prevInner = prev.firstElementChild as HTMLElement | null
    const prevSpacer = prev.lastElementChild as HTMLElement | null
    const prevTop = parseFloat(getComputedStyle(prev).getPropertyValue("--top")) || 0
    const prevEdge = prevInner ? prevTop + prevInner.offsetHeight : vh
    geo.current = {
      doc: wrap.getBoundingClientRect().top + window.scrollY,
      // Kde stojí horní hrana kapitoly, když předchozí začíná odcházet.
      start: Math.max(top + 1, prevEdge + (prevSpacer?.offsetHeight ?? 0) - hold),
    }
  }, [wrapRef, top, vh, hold])

  const drop = useCallback(() => {
    const p = parts.current
    if (!p) return
    p.lift.remove()
    p.rest.remove()
    parts.current = null
  }, [])

  const build = useCallback(() => {
    const inner = innerRef.current
    const prevInner = prevRef.current?.firstElementChild as HTMLElement | null
    const section = prevInner?.querySelector<HTMLElement>(":scope > section")
    const under = inner?.querySelector<HTMLElement>("[data-tear-under]")
    if (!inner || !section || !under) return null

    const r = section.getBoundingClientRect()
    const ir = inner.getBoundingClientRect()
    const ur = under.getBoundingClientRect()
    const w = section.offsetWidth
    const h = section.offsetHeight
    const at = section.querySelector<HTMLElement>("[data-tear-at]")
    const ar = at?.getBoundingClientRect()
    // Podíl výšky prvku (`data-tear-at`) minus odstup nad ním (`data-tear-pad`, px).
    const pad = Number(at?.dataset.tearPad) || 0
    const y = ar ? ar.top - r.top + ar.height * (Number(at?.dataset.tearAt) || 0) - pad : h * 0.85
    const card = section.querySelector<HTMLElement>("[data-tear-piece]")?.getBoundingClientRect()
    const col = card ? Math.min(w, card.right - r.left + 8) : w

    const { edge, split } = tearPath(col, y)
    const first = edge[0]
    const last = edge[edge.length - 1]

    // Utržený díl: kopie oříznutá na kartu nad čarou, v obalu, který se hýbe (stín).
    const lift = document.createElement("div")
    lift.className = s.tearLift
    lift.style.left = `${r.left - ir.left}px`
    lift.style.top = `${r.top - ir.top}px`
    lift.style.width = `${w}px`
    lift.style.height = `${h}px`
    lift.style.transformOrigin = `${col}px 0px`
    const piece = frozenCopy(section, s.tearCopy, w)
    piece.style.clipPath = `polygon(-80px -80px, -80px ${first[1].toFixed(1)}px, ${poly(edge)}, ${last[0].toFixed(1)}px -80px)`
    piece.appendChild(fiberSvg(w, h, fiber(edge, split, -1, 1.5, 3.5, 7)))
    lift.appendChild(piece)
    inner.appendChild(lift)
    copyCanvases(section, piece)

    // Zbytek: pruh pod čarou + pravý sloupec, nad pozadím nové kapitoly.
    const rest = frozenCopy(section, s.tearRest, w)
    rest.style.left = `${r.left - ur.left}px`
    rest.style.top = `${r.top - ur.top}px`
    rest.style.clipPath = `polygon(-80px ${first[1].toFixed(1)}px, ${poly(edge)}, ${last[0].toFixed(1)}px -80px, ${w + 80}px -80px, ${w + 80}px ${h + 80}px, -80px ${h + 80}px)`
    rest.appendChild(fiberSvg(w, h, fiber(edge, split, 1, 3, 7, 41)))
    under.appendChild(rest)
    copyCanvases(section, rest)

    return { lift, piece, rest, col, y }
  }, [innerRef])

  /** Zbytek staré stránky: cukne s trhlinou, na konci taktů se vytáhne zpod sekcí. */
  const restPose = useCallback(
    (a: number) => {
      const p = parts.current
      if (!p) return
      const crack = seg(0, 0.06, a)
      const rip = inOut(seg(0.04, 0.42, a))
      const jolt = a >= 1 ? 0 : crack * 2 + Math.sin(rip * Math.PI) * 3
      const out = seg(0.9, 1, track.get())
      p.rest.style.translate = `0 ${(jolt + out * out * 60).toFixed(1)}px`
      p.rest.style.rotate = `${(out * 1.5).toFixed(2)}deg`
      p.rest.style.opacity = (1 - out).toFixed(3)
    },
    [track]
  )

  const lastA = useRef(0)
  const paint = useCallback(
    (sy: number) => {
      const inner = innerRef.current
      if (!inner) return
      if (!on || !vh) {
        drop()
        inner.style.translate = ""
        inner.style.clipPath = ""
        return
      }
      const { doc, start } = geo.current
      const below = doc - sy - top
      const a = 1 - below / Math.max(1, start - top)
      lastA.current = a

      if (a <= 0) {
        // Ještě nepřišla na řadu: schovaná (pod nízkou předchozí by vykukovala).
        drop()
        inner.style.translate = ""
        inner.style.clipPath = "inset(0 0 100% 0)"
        return
      }
      inner.style.clipPath = ""
      inner.style.translate = a >= 1 ? "" : `0 ${(-below).toFixed(1)}px`
      if (!parts.current) parts.current = build()
      const p = parts.current
      if (!p) return

      const crack = seg(0, 0.06, a)
      const rip = inOut(seg(0.04, 0.42, a))
      const awayRaw = seg(0.36, 0.72, a)
      const away = awayRaw * awayRaw * (1.6 - 0.6 * awayRaw) // rozjezd, pak škubnutí
      const shake = crack > 0 && crack < 1 ? Math.sin(crack * Math.PI * 7) * (1 - crack) * 3 : 0
      const tx = shake - away * p.col * 0.35
      const ty = -(crack * 1.5 + rip * 10) - away * (p.y + top + 200)
      const deg = rip * 9 + away * 16
      const sc = 1 + rip * 0.015 + away * 0.05
      p.lift.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) rotate(${deg.toFixed(3)}deg) scale(${sc.toFixed(4)})`
      p.lift.style.visibility = awayRaw >= 1 ? "hidden" : ""
      restPose(a)
    },
    [on, vh, top, innerRef, build, drop, restPose]
  )

  useMotionValueEvent(scrollY, "change", paint)
  useMotionValueEvent(track, "change", () => restPose(lastA.current))

  useEffect(() => {
    const inner = innerRef.current
    const stage = wrapRef.current?.parentElement
    const again = () => {
      drop()
      measure()
      paint(scrollY.get())
    }
    again()
    const ro = stage ? new ResizeObserver(again) : null
    if (stage) ro?.observe(stage)
    return () => {
      ro?.disconnect()
      drop()
      if (!inner) return
      inner.style.translate = ""
      inner.style.clipPath = ""
    }
  }, [paint, measure, drop, scrollY, innerRef, wrapRef])
}
