"use client"

import { type RefObject, useEffect } from "react"

import { createBall } from "@/motion/ball"
import { palette } from "@/styles/palette.generated"

import { fxPool } from "../fxPool"
import { cracks, type DecorClasses, rng, street, wallCracks, wallRise } from "./geometry"

/**
 * Živá část koláže — port JS bloku `proof` z prototypu:
 * praskliny a značky na zdi (podle rozměru panelu), výšky a mezery zdí
 * s čísly, smyčka fixou kolem prvního čísla, čmáranice (hvězdičky, skok
 * z papíru na zeď) a hlavně míček-traceur, který pořád dokola skáče po
 * zdech, po horní hraně papíru „Psali o nás" a po kartě recenze.
 *
 * Všechno imperativně přes refy (jako prototyp): jde o desítky prvků za
 * sekundu (stopa, obláčky, křída), které React nemá důvod znát.
 *
 * Režim (koláž vs. sloupec) určuje CSS: `--proof-mode: desk | stack` na panelu.
 * JS se ho ptá, místo aby opakoval breakpointy.
 */

export type SceneRefs = {
  panel: RefObject<HTMLDivElement | null>
  cracks: RefObject<SVGSVGElement | null>
  street: RefObject<SVGSVGElement | null>
  scrib: RefObject<SVGSVGElement | null>
  fly: RefObject<HTMLDivElement | null>
  trail: RefObject<SVGSVGElement | null>
  ball: RefObject<HTMLDivElement | null>
  walls: RefObject<HTMLDivElement | null>
  wrow: RefObject<HTMLDivElement | null>
  loop: RefObject<SVGSVGElement | null>
  sheet: RefObject<HTMLDivElement | null>
  card: RefObject<HTMLElement | null>
}

export type SceneClasses = DecorClasses & {
  /** Čmáranice: skupina hvězdiček (doodle), jejich tah, přerušovaná linka, křížek. */
  doo: string
  dooYellow: string
  dooStroke: string
  jumpLine: string
  jumpX: string
  trick: string
  puff: string
  chalkMark: string
}

type Pt = { x: number; y: number }

const TRICKS = ["skok", "precision", "kong", "přeskok", "dash", "dopad", "cat leap", "tic tac", "lazy", "seskok", "wall run"]

export function useProofScene(
  refs: SceneRefs,
  stats: { v: number; label: string }[],
  classes: SceneClasses,
  opts: { go: boolean; reduced: boolean; heavy: boolean }
) {
  const { go, reduced, heavy } = opts
  const statsKey = stats.map((s) => `${s.v}:${s.label}`).join("|")

  useEffect(() => {
    const panel = refs.panel.current
    const fly = refs.fly.current
    const trail = refs.trail.current
    const ball = refs.ball.current
    const wallsEl = refs.walls.current
    const wrow = refs.wrow.current
    if (!panel || !fly || !trail || !ball || !wallsEl || !wrow) return

    let alive = true
    const timers = new Set<number>()
    const later = (fn: () => void, ms: number) => {
      const t = window.setTimeout(() => {
        timers.delete(t)
        if (alive) fn()
      }, ms)
      timers.add(t)
      return t
    }
    const sleep = (ms: number) => new Promise<void>((res) => later(res, ms))
    const R = Math.random

    const walls = () => Array.from(wrow.children) as HTMLElement[]
    const isDesk = () => getComputedStyle(panel).getPropertyValue("--proof-mode").trim() === "desk"
    const size = (el: Element) => el.getBoundingClientRect()

    const state = { cur: null as Pt | null, curI: 0, dir: 1, inView: true }
    // Obláčky a křída: pevná sada prvků, žádné vkládání při každém dopadu.
    const puffs = fxPool(fly, classes.puff, 9)
    const marks = fxPool(fly, classes.chalkMark, 6)

    /* ── praskliny a ulice ── */
    const drawWallDecor = () => {
      const c = refs.cracks.current
      const st = refs.street.current
      if (!c) return
      const { width: W, height: H } = size(c)
      if (!W || !H) return
      c.setAttribute("viewBox", `0 0 ${W} ${H}`)
      c.innerHTML = cracks(W, H, classes)
      if (st) {
        st.setAttribute("viewBox", `0 0 ${W} ${H}`)
        st.innerHTML = street(W, H, classes)
      }
    }

    /* ── zdi: výška z čísla a popisku, mezery z volné šířky ── */
    const layoutWalls = () => {
      const ws = walls()
      wrow.style.transform = ""
      const desk = isDesk()
      const H = wallsEl.clientHeight
      const maxRise = desk ? H * 0.36 : 90
      ws.forEach((w, i) => {
        const s = stats[i]
        if (s) w.style.setProperty("--rise", `${wallRise(s.v, s.label, maxRise)}px`)
        w.style.marginRight = ""
      })
      if (desk && ws.length) {
        const W = wrow.clientWidth
        const used = ws.reduce((a, w) => a + w.offsetWidth, 0)
        const minG = 14 * (ws.length - 1)
        if (used + minG > W) {
          const k = W / (used + minG)
          wrow.style.transformOrigin = "0 100%"
          wrow.style.transform = `scale(${k.toFixed(3)})`
          ws.forEach((w, i) => {
            if (i < ws.length - 1) w.style.marginRight = "14px"
          })
        } else {
          const free = W - used
          const r = rng(3)
          const parts = ws.map(() => 0.5 + r())
          const sum = parts.reduce((a, b) => a + b, 0)
          ws.forEach((w, i) => {
            if (i < ws.length - 1) w.style.marginRight = `${((free * parts[i]) / sum).toFixed(1)}px`
          })
        }
      }
      ws.forEach((w, i) => {
        const svg = w.querySelector("svg")
        if (!svg) return
        const ww = w.offsetWidth
        const hh = w.offsetHeight
        svg.setAttribute("viewBox", `0 0 ${ww} ${hh}`)
        svg.innerHTML = wallCracks(i, ww, hh)
      })
    }

    /* ── smyčka fixou kolem prvního čísla ── */
    const placeLoop = () => {
      const L = refs.loop.current
      const n = walls()[0]?.querySelector("[data-n]")
      if (!L || !n) return
      const r = size(n)
      const c = size(wallsEl)
      L.style.left = `${r.left - c.left - r.width * 0.35}px`
      L.style.top = `${r.top - c.top - r.height * 0.35}px`
      L.style.width = `${r.width * 1.7}px`
      L.style.height = `${r.height * 1.7}px`
    }

    /* ── čmáranice podle rozvržení: hvězdičky, skok z papíru na první zeď ── */
    const scribble = () => {
      const svg = refs.scrib.current
      if (!svg) return
      if (!isDesk()) {
        svg.innerHTML = ""
        return
      }
      const pr = size(panel)
      const W = pr.width
      const H = pr.height
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`)
      const rel = (el: Element) => {
        const r = size(el)
        return { x: r.left - pr.left, y: r.top - pr.top, w: r.width, h: r.height }
      }
      const star = (x: number, y: number, k: number, rot: number) =>
        `<g transform="translate(${x} ${y}) rotate(${rot})"><path class="${classes.dooStroke}" pathLength="1" d="M0 ${-k} L0 ${k} M${-k} 0 L${k} 0 M${-k * 0.7} ${-k * 0.7} L${k * 0.7} ${k * 0.7} M${k * 0.7} ${-k * 0.7} L${-k * 0.7} ${k * 0.7}"/></g>`
      let s = `<g class="${classes.doo} ${classes.dooYellow}">`
      s += star(W * 0.235, H * 0.07, 9, 12) + star(W * 0.258, H * 0.115, 5, -8) + star(W * 0.9, H * 0.6, 7, 20)
      s += "</g>"
      const sheet = refs.sheet.current
      const w0 = walls()[0]
      if (sheet && w0) {
        const sh = rel(sheet)
        const wr = rel(w0)
        const a = { x: sh.x + sh.w * 0.42, y: sh.y + sh.h + 10 }
        const b = { x: wr.x + wr.w * 0.5, y: wr.y - 16 }
        s += `<path class="${classes.jumpLine}" d="M${a.x} ${a.y} C ${a.x + 40} ${a.y + 50}, ${b.x - 60} ${b.y - 70}, ${b.x} ${b.y}"/>`
        s += `<path class="${classes.jumpX}" d="M${a.x - 6} ${a.y - 6} l12 12 M${a.x + 6} ${a.y - 6} l-12 12"/>`
      }
      svg.innerHTML = s
    }

    /* ── míček ── */
    const PRESS = () => walls().length
    const CARD = () => walls().length + 1

    /** Místo, kde míček stojí na ploše `i` (zeď, papír, karta); `u` 0–1 po šířce. */
    const topOf = (i: number, u: number): Pt => {
      const c = size(fly)
      const ws = walls()
      if (i === PRESS() && refs.sheet.current) {
        const r = size(refs.sheet.current)
        const t = Math.tan((1.2 * Math.PI) / 180)
        const x = r.left - c.left + r.width * (0.48 + 0.34 * u)
        const cx = r.left - c.left + r.width / 2
        const top = r.top - c.top + (r.width * t) / 2 + 7
        return { x, y: top - (x - cx) * t - 9 }
      }
      if (i === CARD() && refs.card.current) {
        const r = size(refs.card.current)
        return { x: r.left - c.left + r.width * (0.1 + 0.32 * u), y: r.top - c.top - 9 }
      }
      const w = ws[Math.min(i, ws.length - 1)]
      if (!w) return { x: 0, y: 0 }
      const r = size(w)
      return { x: r.left - c.left + r.width * (0.18 + 0.64 * u), y: r.top - c.top - 9 }
    }

    const nearestWall = (x: number) => {
      const c = size(fly)
      let bi = 0
      let bd = 1e9
      walls().forEach((w, i) => {
        const r = size(w)
        const d = Math.abs(r.left - c.left + r.width / 2 - x)
        if (d < bd) {
          bd = d
          bi = i
        }
      })
      return bi
    }

    // Skok hraje prohlížeč (motion/ball), ne JS v každém snímku.
    const bb = createBall(ball)
    const place = (p: Pt) => {
      bb.place(p)
      ball.style.opacity = "1"
    }

    const jump = async (a: Pt, b: Pt, dur: number, arcIn: number) => {
      const arc = Math.max(10, Math.min(arcIn, Math.min(a.y, b.y) - 14))
      await bb.jump(a, b, { dur, arc, trail: heavy ? trail : null, trailOpacity: 0.5 })
      bb.squash(9)
    }

    const trick = (p: Pt, name?: string) => {
      const t = document.createElement("span")
      t.className = classes.trick
      t.dataset.fx = ""
      t.textContent = name || TRICKS[(R() * TRICKS.length) | 0]
      t.style.left = `${p.x}px`
      t.style.top = `${p.y - 32}px`
      fly.appendChild(t)
      later(() => t.remove(), 1400)
    }

    const pickNext = () => {
      const ws = walls()
      const roll = R()
      const onWall = state.curI < ws.length
      const desk = isDesk()
      if (onWall) {
        if (roll < 0.12) return state.curI
        if (desk && roll < 0.24 && refs.card.current) {
          const cardR = size(refs.card.current)
          const wr = size(ws[state.curI])
          return wr.left + wr.width / 2 > cardR.left - 120 ? CARD() : PRESS()
        }
        const stepN = roll > 0.88 ? 2 : 1
        let n = state.curI + state.dir * stepN
        if (n < 0 || n >= ws.length) {
          state.dir *= -1
          n = state.curI + state.dir * stepN
        }
        return Math.max(0, Math.min(ws.length - 1, n))
      }
      // Na papíře nebo na kartě — jen v koláži; po přepnutí na sloupec zpátky na zeď.
      if (!desk) return nearestWall(state.cur?.x ?? 0)
      if (state.curI === PRESS()) {
        if (roll < 0.4) return PRESS()
        if (roll < 0.62) return CARD()
        return nearestWall((state.cur?.x ?? 0) + 60)
      }
      if (roll < 0.3) return CARD()
      if (roll < 0.55) return PRESS()
      return nearestWall((state.cur?.x ?? 0) - 40)
    }

    const land = (next: number, to: Pt) => {
      const ws = walls()
      if (next < ws.length) {
        ws[next].animate(
          [{ transform: "none" }, { transform: "translateY(4px)", offset: 0.3 }, { transform: "none" }],
          { duration: 400, easing: "cubic-bezier(.16,1,.3,1)" }
        )
      }
      if (!heavy) return
      for (let k = 0; k < 3; k++) {
        const pf = puffs.take()
        pf.style.left = `${to.x}px`
        pf.style.top = `${to.y + 9}px`
        puffs.play(
          pf,
          [
            { opacity: 0.55, transform: "scale(.6)" },
            { opacity: 0, transform: `translate(${(R() - 0.5) * 30}px,${-6 - R() * 14}px) scale(${1.4 + R()})` },
          ],
          { duration: 520 + R() * 300, easing: "cubic-bezier(.16,1,.3,1)" }
        )
      }
      if (next !== CARD()) {
        const mk = marks.take()
        const w = 10 + R() * 14
        mk.style.width = `${w}px`
        mk.style.left = `${to.x - w / 2}px`
        mk.style.top = `${to.y + 10}px`
        const peak = next === PRESS() ? 0.35 : 0.5
        mk.style.background = next === PRESS() ? palette.fomInk : ""
        marks.play(mk, [{ opacity: peak }, { opacity: peak, offset: 0.4 }, { opacity: 0 }], { duration: 4200 })
      }
    }

    const run = async () => {
      state.cur = topOf(0, 0.3)
      place(state.cur)
      while (alive) {
        // Mimo obraz, skrytá karta, nebo sekce schovaná pod další kapitolou.
        if (document.hidden || !state.inView || !state.cur || panel.closest("[data-fom-off]")) {
          await sleep(400)
          continue
        }
        const ws = walls()
        const next = pickNext()
        const same = next === state.curI
        const to = topOf(next, same ? R() : 0.12 + R() * 0.76)
        const from = state.cur
        const dist = Math.hypot(to.x - from.x, to.y - from.y)
        const up = Math.max(0, from.y - to.y)
        const down = Math.max(0, to.y - from.y)
        const dur = same ? 430 : Math.min(1050, 380 + dist * 0.55 + up * 0.6)
        const arc = same ? 30 : Math.max(50, Math.min(170, 34 + dist * 0.3)) + up * 0.45 - down * 0.15
        await jump(from, to, dur, arc)
        if (!alive) return
        if (!same) {
          if (up > 60) trick(to, R() < 0.5 ? "wall run" : "climb up")
          else if (down > 60) trick(to, R() < 0.5 ? "drop" : "seskok")
          else if (R() < 0.5) trick(to)
        }
        land(next, to)
        if (next < ws.length && state.curI >= ws.length) state.dir = next < ws.length / 2 ? 1 : -1
        state.cur = to
        state.curI = next
        await sleep(same ? 140 + R() * 300 : 180 + R() * 520)
      }
    }

    /* ── start, změny rozměru ── */
    let ready = false
    const boot = () => {
      drawWallDecor()
      layoutWalls()
      placeLoop()
      scribble()
      if (state.cur) {
        state.cur = topOf(state.curI, 0.5)
        place(state.cur)
      }
    }

    let rz = 0
    const ro = new ResizeObserver(() => {
      if (!ready) return
      window.clearTimeout(rz)
      rz = later(boot, 120)
    })
    ro.observe(panel)

    const io = new IntersectionObserver(
      (es) => {
        state.inView = es[0]?.isIntersecting ?? true
      },
      { threshold: 0.1 }
    )
    io.observe(wallsEl)

    const fonts = typeof document !== "undefined" && document.fonts ? document.fonts.ready : Promise.resolve()
    fonts.then(() => {
      if (!alive) return
      boot()
      ready = true
      if (!go) return
      // Odlehčená verze (slabý stroj, telefon): bez skákajícího míčku.
      if (!heavy) {
        ball.style.opacity = "0"
        return
      }
      if (reduced) {
        const at = topOf(Math.min(2, walls().length - 1), 0.5)
        state.cur = at
        state.curI = Math.min(2, walls().length - 1)
        place(at)
      } else {
        void run()
      }
    })

    return () => {
      alive = false
      timers.forEach((t) => window.clearTimeout(t))
      bb.stop()
      ro.disconnect()
      io.disconnect()
      puffs.clear()
      marks.clear()
      fly.querySelectorAll("[data-fx]").forEach((el) => el.remove())
      trail.innerHTML = ""
      ball.style.opacity = ""
    }
    // `refs` a `classes` jsou stálé (refy, CSS modul); `stats` hlídá `statsKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [go, reduced, heavy, statsKey])
}
