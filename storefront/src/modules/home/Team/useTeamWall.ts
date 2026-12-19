"use client"

import { palette } from "@/styles/palette.generated"
import type { MutableRefObject, RefObject } from "react"
import { useEffect, useRef, useState } from "react"

import { createBall, type Pt } from "@/motion/ball"
import { markFocus, mayIdle, scrolling } from "@/motion/glitch"
import { pointerDepth } from "@/motion/pointer-depth"
import { holdScroll } from "@/motion/scrollWall"
import { sfx } from "@/motion/sound/engine"
import { tick as clock, type Lane, type TickHandle } from "@/motion/ticker"

import { fxPool } from "../fxPool"
import { useChapter, useHomeStage } from "../Scroll/context"
import { MAP, TRICKS, WORDS, type Member } from "./data"
import { hurryAnimations, RUSH_MAX, rushOf } from "./rush"
import s from "./style.module.scss"

/**
 * Život nástěnky (port prototypu, blok `tym`):
 * - nástup fotek po otevření brány a vjezdu do okna (`entered`);
 * - najetí na fotku: obří přezdívka za nástěnkou, glitch fotky, záblesk
 *   jména v bočním nápisu;
 * - volnoběh: mikroglitche fotek, „přepisování" graffiti, záblesky bočního
 *   nápisu;
 * - paralaxa drobností za myší;
 * - míček, který skáče po horních hranách fotek a lístečků.
 *
 * Všechno se zastaví mimo obraz, ve skryté záložce a pod otevřeným oknem.
 * Canvas a nekonečné smyčky jen na stroji, který je unese (`heavy`).
 */

/** Rozvržení nástěnky — stejná podmínka jako `h(sm)` bez `h(phs)` ve stylech. */
export const DESK_Q =
  "(min-width: 900px) and (orientation: landscape) and (min-height: 521px)"

const R = Math.random

/* Nástup lidí scrollem (úvodní stránka, režim pin): úvod + takt na člověka
   (podíl výšky okna scrollu). */
const BEAT_LEAD = 0.12
const BEAT_PER = 0.34
/** Nejkratší rozestup dvou nástupů (ms) — rychlé kolečko nespustí všechny naráz. */
const BEAT_GAP = 720
/** Rozestup, když čeká víc lidí naráz (scroll je předběhl, stránka stojí u zdi). */
const BEAT_GAP_CATCHUP = 460
/** Kdo scrolluje rychle, nečeká: o kolik nástup zrychlí každý člověk, kterého
    scroll už přivedl, ale na zdi ještě není (klient 19. 12. 2026). */
const BEAT_HASTE = 1.25
/** Po plácnutí posledního ještě lístek a páska (ms) — pak zeď pustí dál. */
const BEAT_SETTLE = 1150
/** Pojistka zdi: nástup se tak dlouho nepohnul (ms) → pustit (nikdy nezaseknout stránku). */
const WALL_STUCK = 4500
/** Příjezd zprava (Scroll/Pan.tsx): úvod stěny (boční nápis, nadpis) začne, jakmile
    stěna vjíždí do okna — jinak by přijela prázdná. */
const PAN_SEEN = 0.25
/** Kdy po přezdívce v pozadí plácne fotka (ms). */
const BEAT_SLAP = 380
/** Lidé až po úvodu stěny (nápis, linky, nadpis se dopíše) — ms od `entered`. */
const BEAT_AFTER_INTRO = 1500
/** Nástup podle pohledu: lidé až po nadpisu (ms od `entered`) a rozestup dvou naráz. */
const VIEW_AFTER_INTRO = 700
const VIEW_GAP = 170

const rgba = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
}

const GC = [palette.fomCard, palette.fomInk, palette.fomAcid]

type Args = {
  wallRef: RefObject<HTMLDivElement | null>
  members: Member[]
  modalRef: MutableRefObject<number>
  heavy: boolean
  reduced: boolean
  go: boolean
}

export function useTeamWall({
  wallRef,
  members,
  modalRef,
  heavy,
  reduced,
  go,
}: Args) {
  const [entered, setEntered] = useState(false)
  /** Kdy stěna nastoupila (performance.now) — lidé čekají na úvod. */
  const enteredAt = useRef(0)
  const membersRef = useRef(members)
  membersRef.current = members
  /** Obří přezdívka za nástěnkou — z hlavního efektu (najetí ji používá taky). */
  const nameApi = useRef<{ show(name: string): void; hide(): void } | null>(
    null
  )

  /* ── nástup lidí scrollem: sekce dojede, přišpendlí se a každý další kus
     scrollu přivede jednoho člověka — za nástěnkou proteče jeho přezdívka
     (jako při najetí), pak fotka plácne na zeď a přilepí se lístek. Zpátky
     se odlepují. Jen úvodní stránka na desktopu bez omezeného pohybu. ── */
  const chapter = useChapter()
  const stage = useHomeStage()
  const vh = stage?.vh ?? 0
  const setTrack = chapter?.setTrack
  const beats = !reduced && !!stage?.pin && vh > 0 && members.length > 0
  const ownPx = beats
    ? Math.round((vh * (BEAT_LEAD + BEAT_PER * members.length)) / 1.5)
    : 0
  useEffect(() => {
    if (!setTrack) return
    setTrack(ownPx)
    return () => setTrack(0)
  }, [setTrack, ownPx])

  const track = chapter?.track
  const trackOn = !!chapter?.trackOn
  const trackYRef = useRef(chapter?.trackY)
  trackYRef.current = chapter?.trackY
  useEffect(() => {
    const wall = wallRef.current
    if (!beats || !trackOn || !track || !wall || !ownPx) return
    // pořadí podle místa na nástěnce: horní řada první, spodní fotky se
    // pak lepí přes ně (shora dolů, jak čte oko)
    const slotOf = (el: HTMLElement) => MAP[Number(el.dataset.i)] ?? 0
    const byI = (sel: string) =>
      Array.from(wall.querySelectorAll<HTMLElement>(sel)).sort(
        (a, b) => slotOf(a) - slotOf(b)
      )
    const photos = byI("[data-ph]")
    const notes = byI("[data-nt]")
    const n = photos.length
    if (!n) return
    wall.dataset.beats = ""
    const total = BEAT_LEAD + BEAT_PER * n
    const at = photos.map(
      (_, i) => (BEAT_LEAD + BEAT_PER * i + BEAT_PER * 0.3) / total
    )
    const W = wall.clientWidth || 1
    const side = (el: Element) => {
      const r = el.getBoundingClientRect()
      const w = wall.getBoundingClientRect()
      return ((r.left - w.left + r.width / 2) / W) * 2 - 1
    }

    let shown = 0
    let target = 0
    let timer = 0
    /** Kdy nastoupil poslední člověk a jaký rozestup po něm platí (před zrychlením). */
    let shownAt = -Infinity
    let gap = 0
    /* Scroll nástup jen spouští; tempo určuje, o kolik scroll předběhl zeď
       (BEAT_HASTE), a za polovinou taktu i průchod sám (rush.ts). Kratší jsou
       rozestupy, plácnutí, páska i CSS animace. Nezpomaluje, dokud se člověk
       nevrátí zpátky. */
    let rush = 1
    const sp = (ms: number) => ms / rush
    const hurry = () => requestAnimationFrame(() => hurryAnimations(wall, rush))
    /** Poslední už dosedl (fotka, lístek, páska). */
    let settled = false
    /** Kdy se nástup naposled pohnul (pojistka zdi). */
    let movedAt = performance.now()
    const subs = new Set<number>()
    const later = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        subs.delete(id)
        fn()
      }, ms)
      subs.add(id)
    }
    const nameOf = (i: number) =>
      membersRef.current[Number(photos[i]?.dataset.i)]?.name ?? ""

    const show = (i: number) => {
      const ph = photos[i]
      const nt = notes[i]
      nameApi.current?.show(nameOf(i))
      sfx.whoosh(1, 0.5, 0.08)
      movedAt = performance.now()
      if (i === n - 1) later(() => (settled = shown === n), sp(BEAT_SLAP + BEAT_SETTLE))
      later(() => {
        ph.getAnimations().forEach((a) => a.cancel())
        ph.dataset.on = ""
        if (nt) {
          nt.getAnimations().forEach((a) => a.cancel())
          nt.dataset.on = ""
        }
        hurry()
        const p = side(ph)
        later(() => sfx.slap(0.85, p), sp(550))
        later(() => sfx.tape("lay", p), sp(790))
        later(() => nt && sfx.slap(0.4, side(nt)), sp(1100))
      }, sp(BEAT_SLAP))
      // po posledním přezdívka doteče a zmizí
      if (i === n - 1)
        later(() => shown === n && nameApi.current?.hide(), sp(BEAT_SLAP + 1700))
    }
    const hide = (i: number) => {
      settled = false
      const ph = photos[i]
      const nt = notes[i]
      for (const el of [ph, nt]) {
        if (!el || el.dataset.on === undefined) continue
        const a = el.animate(
          [
            { opacity: 1, translate: "0 0" },
            { opacity: 0, translate: "0 -16px" },
          ],
          { duration: 200, easing: "ease-in" }
        )
        a.onfinish = () => delete el.dataset.on
      }
      sfx.tape("rip", side(ph))
      if (i > 0) nameApi.current?.show(nameOf(i - 1))
      else nameApi.current?.hide()
    }

    const pump = () => {
      timer = 0
      if (shown < target) {
        // úvod stěny ještě běží (nebo nezačal): počkat
        const wait = enteredAt.current
          ? Math.max(enteredAt.current + sp(BEAT_AFTER_INTRO), shownAt + sp(gap)) - performance.now()
          : 200
        if (wait > 0) {
          timer = window.setTimeout(pump, wait)
          return
        }
        show(shown++)
        shownAt = performance.now()
        gap = target - shown >= 2 ? BEAT_GAP_CATCHUP : BEAT_GAP
        if (shown < target) timer = window.setTimeout(pump, sp(gap))
        return
      }
      if (shown > target) {
        subs.forEach((id) => window.clearTimeout(id))
        subs.clear()
        hide(--shown)
        if (shown > target) timer = window.setTimeout(pump, 90)
      }
    }
    const sync = (v: number) => {
      const p = v
      const before = target
      target = at.filter((a) => p >= a).length
      if (target < before) rush = 1
      const pace = Math.min(
        RUSH_MAX,
        Math.max(rushOf(p), 1 + BEAT_HASTE * Math.max(0, target - shown - 1))
      )
      if (pace > rush) {
        rush = pace
        hurry()
        // čekání naplánované ještě v pomalejším tempu se přepočítá
        if (timer) {
          window.clearTimeout(timer)
          timer = 0
        }
      }
      // nový nástup čeká: pojistka zdi měří od teď
      if (target > shown && before <= shown) movedAt = performance.now()
      if (target < shown && timer) {
        window.clearTimeout(timer)
        timer = 0
      }
      if (!timer) pump()
    }
    sync(track.get())
    const off = track.on("change", sync)

    /* Zeď: dokud nejsou všichni na nástěnce, stránka z týmu neodjede
       (kolečkem / klávesami — skok z lišty kapitol ano). */
    const release = holdScroll(() => {
      if (settled && shown === n) return Infinity
      if (performance.now() - movedAt > WALL_STUCK) return Infinity
      const y = trackYRef.current?.(1) ?? NaN
      return Number.isFinite(y) ? y : Infinity
    })

    return () => {
      release()
      off()
      window.clearTimeout(timer)
      subs.forEach((id) => window.clearTimeout(id))
      delete wall.dataset.beats
      ;[...photos, ...notes].forEach((el) => delete el.dataset.on)
    }
  }, [beats, trackOn, track, wallRef, ownPx])

  useEffect(() => {
    if (entered && !enteredAt.current) enteredAt.current = performance.now()
  }, [entered])

  /* ── nástup lidí podle pohledu (všude, kde neběží takt scrollem) ──────────
     Klient 17. 12. 2026: časová sekvence byla pomalá. Každý člověk (fotka +
     lístek) přiletí ve chvíli, kdy jeho fotka vjede do okna — nahoře první
     dva, další až tam člověk dojede. Kdo vjede naráz, jde v krátkém sledu.
     Nadpis a linky běží dál po `.in`; lidé až chvilku po něm. */
  const view = !reduced && !beats && members.length > 0
  useEffect(() => {
    const wall = wallRef.current
    if (!view || !wall) return
    const photos = Array.from(wall.querySelectorAll<HTMLElement>("[data-ph]")).sort(
      (a, b) => (MAP[Number(a.dataset.i)] ?? 0) - (MAP[Number(b.dataset.i)] ?? 0)
    )
    if (!photos.length) return
    wall.dataset.view = ""
    const noteOf = (ph: HTMLElement) =>
      wall.querySelector<HTMLElement>(`[data-nt="${ph.dataset.i}"]`)
    const W = wall.clientWidth || 1
    const side = (el: Element) => {
      const r = el.getBoundingClientRect()
      const w = wall.getBoundingClientRect()
      return ((r.left - w.left + r.width / 2) / W) * 2 - 1
    }
    const queue: HTMLElement[] = []
    const timers = new Set<number>()
    const later = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        timers.delete(id)
        fn()
      }, ms)
      timers.add(id)
    }
    let busy = false
    const drain = () => {
      const start = enteredAt.current ? enteredAt.current + VIEW_AFTER_INTRO - performance.now() : -1
      if (start === -1 || start > 0) {
        busy = true
        later(drain, start === -1 ? 120 : start)
        return
      }
      const ph = queue.shift()
      if (!ph) {
        busy = false
        return
      }
      busy = true
      ph.dataset.on = ""
      const nt = noteOf(ph)
      if (nt) nt.dataset.on = ""
      const p = side(ph)
      later(() => sfx.slap(0.75, p), 550)
      later(() => sfx.tape("lay", p), 790)
      later(drain, VIEW_GAP)
    }
    const io = new IntersectionObserver(
      (entries) => {
        const fresh = entries
          .filter((e) => e.isIntersecting)
          .map((e) => e.target as HTMLElement)
          .filter((el) => el.dataset.on === undefined && !queue.includes(el))
          .sort((a, b) => photos.indexOf(a) - photos.indexOf(b))
        fresh.forEach((el) => io.unobserve(el))
        queue.push(...fresh)
        if (!busy) drain()
      },
      { threshold: 0.3 }
    )
    photos.forEach((ph) => io.observe(ph))
    return () => {
      io.disconnect()
      timers.forEach((id) => window.clearTimeout(id))
      delete wall.dataset.view
      photos.forEach((ph) => {
        delete ph.dataset.on
        const nt = noteOf(ph)
        if (nt) delete nt.dataset.on
      })
    }
  }, [view, wallRef, members.length])

  /* Nástup: brána preloaderu + horní hrana stěny ve spodních dvou třetinách okna, jednou
     (nástup je sekvence — ať se nespustí, když je vidět jen okraj).
     Na úvodní stránce přijíždí zprava: ještě musí dojet (`panIn`). */
  const panIn = chapter?.panIn
  useEffect(() => {
    const wall = wallRef.current
    if (!wall || !go || entered) return
    let near = false
    const check = () => {
      if (near && (!beats || !panIn || panIn.get() >= PAN_SEEN)) setEntered(true)
    }
    const offPan = panIn?.on("change", check)
    const io = new IntersectionObserver(
      (es) => {
        near = es[es.length - 1].isIntersecting
        check()
      },
      // úvodní stránka (takt scrollem): až stěna dojede nahoru — nejdřív
      // přijede prázdná, pak se napíše nadpis a doběhne grafika
      { rootMargin: beats ? "0px 0px -87% 0px" : "0px 0px -32% 0px", threshold: 0 }
    )
    io.observe(wall)
    return () => {
      offPan?.()
      io.disconnect()
    }
  }, [wallRef, go, entered, beats, panIn])

  /* Zvuky nástupu (jen se zapnutým zvukem): časy podle CSS animací v .wall.in
     (style.module.scss) — slova v pozadí vyjedou, nadpis se napíše, fotky
     dopadnou (toss ~58 %), přilepí páska, plácnou lístky. */
  useEffect(() => {
    const wall = wallRef.current
    if (!entered || !wall || !sfx.on) return
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const W = wall.clientWidth || 1
    const side = (el: Element) => {
      const r = el.getBoundingClientRect()
      const w = wall.getBoundingClientRect()
      return ((r.left - w.left + r.width / 2) / W) * 2 - 1
    }
    const cue: [number, () => void][] = [
      [50, () => sfx.whoosh(1, 1, 0.1)],
      [1000, () => sfx.write(750)],
      [1650, () => sfx.hop(0.3)],
      [2450, () => sfx.slap(0.6, 0.6)],
      [2650, () => sfx.slap(0.6, -0.6)],
      [2850, () => sfx.hop(0.25)],
    ]
    // nástup lidí scrollem má zvuky vlastní (výše)
    if (wall.dataset.beats === undefined && wall.dataset.view === undefined)
      wall.querySelectorAll<HTMLElement>("[data-ph]").forEach((ph) => {
        const d = (parseFloat(ph.style.getPropertyValue("--d")) || 1.45) * 1000
        const p = side(ph)
        cue.push(
          [d + 550, () => sfx.slap(0.75, p)],
          [d + 790, () => sfx.tape("lay", p)]
        )
      })
    const ids = cue.map(([ms, fn]) => window.setTimeout(fn, ms))
    return () => ids.forEach((t) => window.clearTimeout(t))
  }, [wallRef, entered])

  useEffect(() => {
    const wall = wallRef.current
    const board = wall?.querySelector<HTMLElement>("[data-board]")
    const hname = wall?.querySelector<HTMLElement>("[data-hname]")
    const sideV = wall?.querySelector<HTMLElement>("[data-side]")
    const vg = wall?.querySelector<HTMLElement>("[data-vg]")
    const faint = wall?.querySelector<HTMLElement>("[data-faint]")
    if (!wall || !board || !hname || !sideV || !vg || !faint) return

    let alive = true
    let inView = false
    const timers = new Set<number>()
    const frames = new Set<TickHandle>()
    const cleanups: (() => void)[] = []

    const later = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        timers.delete(id)
        if (alive) fn()
      }, ms)
      timers.add(id)
    }
    /* Jeden snímek na společných hodinách (motion/ticker): míček a paralaxa = „smooth"
       (60 / 120 fps podle stroje), glitch fotek = „glitch" (24 / 12 fps). */
    const frame = (fn: (now: number, dt: number) => void, lane: Lane = "smooth") => {
      const h: TickHandle = clock(
        (now, dt) => {
          h.stop()
          frames.delete(h)
          if (alive) fn(now, dt)
          return false
        },
        { lane }
      )
      frames.add(h)
      return h
    }
    const sleep = (ms: number) => new Promise<void>((res) => later(res, ms))
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement | Window | Document,
      type: K | string,
      fn: (e: any) => void,
      opts?: AddEventListenerOptions
    ) => {
      el.addEventListener(type, fn, opts)
      cleanups.push(() => el.removeEventListener(type, fn, opts))
    }

    const desk = window.matchMedia(DESK_Q)
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)")
    // + sekce schovaná pod další kapitolou úvodní stránky (Scroll/Chapter)
    const busy = () =>
      document.hidden ||
      modalRef.current >= 0 ||
      !inView ||
      !!wall.closest("[data-fom-off]")

    const io = new IntersectionObserver(
      (es) => (inView = es[0].isIntersecting),
      { threshold: 0.1 }
    )
    io.observe(wall)
    cleanups.push(() => io.disconnect())

    const photos = Array.from(board.querySelectorAll<HTMLElement>("[data-ph]"))
    const notes = Array.from(board.querySelectorAll<HTMLElement>("[data-nt]"))
    const memberOf = (el: HTMLElement) =>
      membersRef.current[Number(el.dataset.ph)] ?? membersRef.current[0]

    /* ---- boční nápis: délka slova = výška nástěnky (CSS: 100cqh / --vk) ---- */
    const fitSide = () => {
      const prev = sideV.style.fontSize
      sideV.style.fontSize = "100px"
      const len = sideV.getBoundingClientRect().height
      sideV.style.fontSize = prev
      if (len > 0) wall.style.setProperty("--vk", (len / 100).toFixed(4))
    }
    fitSide()
    document.fonts?.ready.then(() => alive && fitSide())

    /* ---- obří přezdívka za nástěnkou ---- */
    const showName = (name: string) => {
      const text = `${name} `.repeat(6)
      const rows = [
        ["0s", "3%", "11s"],
        [".16s", "4.5%", "9s"],
      ].map(([dl, dx, sp]) => {
        const row = document.createElement("div")
        row.style.setProperty("--dl", dl)
        const span = document.createElement("span")
        span.style.setProperty("--dx", dx)
        span.style.setProperty("--sp", sp)
        span.textContent = text
        row.appendChild(span)
        return row
      })
      hname.classList.remove(s.on)
      hname.replaceChildren(...rows)
      void hname.offsetWidth
      hname.classList.add(s.on)
    }
    const hideName = () => hname.classList.remove(s.on)
    nameApi.current = { show: showName, hide: hideName }
    cleanups.push(() => (nameApi.current = null))

    /* ---- glitch fotky (canvas) ---- */
    const photoImg = (ph: HTMLElement) =>
      ph.querySelector<HTMLImageElement>("[data-im] img")
    const glitch = (ph: HTMLElement) => {
      const cv = ph.querySelector<HTMLCanvasElement>("[data-gl]")
      const img = photoImg(ph)
      const ctx = cv?.getContext("2d")
      if (!cv || !img || !ctx) return () => {}
      let live = true
      let last = 0
      let raf: TickHandle | null = null
      const t0 = performance.now()
      const W = (cv.width = cv.clientWidth)
      const H = (cv.height = cv.clientHeight)
      const draw = (now: number) => {
        if (!live) return
        raf = frame(draw, "glitch")
        const burst = now - t0 < 450
        const fps = burst ? 12 : 5
        if (now - last < 1000 / fps) return
        last = now
        ctx.clearRect(0, 0, W, H)
        if (!burst && R() < 0.88) return
        ctx.save()
        if (img.naturalWidth) {
          const sc = Math.max(W / img.naturalWidth, H / img.naturalHeight)
          const ox = (W - img.naturalWidth * sc) / 2
          const oy = (H - img.naturalHeight * sc) / 2
          const n = burst ? 1 + ((R() * 2) | 0) : R() < 0.3 ? 1 : 0
          for (let k = 0; k < n; k++) {
            const y = R() * H
            const h = 3 + R() * (burst ? 22 : 8)
            const dx = (R() - 0.5) * (burst ? 40 : 12)
            ctx.drawImage(
              img,
              0,
              (y - oy) / sc,
              img.naturalWidth,
              h / sc,
              ox + dx,
              y,
              img.naturalWidth * sc,
              h
            )
            if (R() < 0.4) {
              ctx.fillStyle = rgba(palette.fomAcid, burst ? 0.28 : 0.14)
              ctx.fillRect(0, y, W, h)
            }
          }
        }
        const nc = burst ? 3 + ((R() * 3) | 0) : 1
        const AL = burst ? 1 : 0.45
        for (let c = 0; c < nc; c++) {
          const cx = R() * W
          const cy = R() * H
          const n = [1, 4, 6, 8, 12][(R() * 5) | 0]
          const col = GC[(R() * 3) | 0]
          for (let e = 0; e < n; e++) {
            const x = cx + (R() - 0.5) * 60
            const y = cy + (R() - 0.5) * 40
            const t = R()
            ctx.globalAlpha = (0.55 + R() * 0.35) * AL
            ctx.fillStyle = R() < 0.8 ? col : GC[(R() * 3) | 0]
            if (t < 0.45) {
              const z = 2 + R() * 5
              ctx.fillRect(x | 0, y | 0, z, z)
            } else if (t < 0.75) {
              ctx.fillRect(x | 0, y | 0, 8 + R() * 26, 4 + R() * 10)
            } else {
              const r = 6 + R() * 16
              const v = 3 + ((R() * 3) | 0)
              ctx.beginPath()
              for (let q = 0; q < v; q++) {
                const a = (q / v) * 6.283 + R()
                const rr = r * (0.5 + R() * 0.6)
                if (q) ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr)
                else ctx.moveTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr)
              }
              ctx.fill()
            }
          }
          ctx.globalAlpha = 1
        }
        ctx.restore()
      }
      raf = frame(draw, "glitch")
      return () => {
        live = false
        if (raf) {
          raf.stop()
          frames.delete(raf)
        }
        ctx.clearRect(0, 0, W, H)
      }
    }

    /* ---- mikroglitch ve volnoběhu ---- */
    const micro = (ph: HTMLElement) => {
      const cv = ph.querySelector<HTMLCanvasElement>("[data-gl]")
      const img = photoImg(ph)
      const ctx = cv?.getContext("2d")
      if (!cv || !img || !ctx) return
      const W = (cv.width = cv.clientWidth)
      const H = (cv.height = cv.clientHeight)
      let f = 0
      const n = 3 + ((R() * 3) | 0)
      const tick = () => {
        ctx.clearRect(0, 0, W, H)
        if (f++ >= n || ph.matches(":hover")) return
        if (img.naturalWidth && R() < 0.7) {
          const sc = Math.max(W / img.naturalWidth, H / img.naturalHeight)
          const ox = (W - img.naturalWidth * sc) / 2
          const oy = (H - img.naturalHeight * sc) / 2
          const y = R() * H
          const h = 2 + R() * 7
          const dx = (R() - 0.5) * 16
          ctx.globalAlpha = 0.85
          ctx.filter = "saturate(.9) contrast(1.1)"
          ctx.drawImage(
            img,
            0,
            (y - oy) / sc,
            img.naturalWidth,
            h / sc,
            ox + dx,
            y,
            img.naturalWidth * sc,
            h
          )
          ctx.filter = "none"
        }
        const cx = R() * W
        const cy = R() * H
        const k = [1, 3, 4, 6][(R() * 4) | 0]
        for (let e = 0; e < k; e++) {
          ctx.globalAlpha = 0.25 + R() * 0.3
          ctx.fillStyle = GC[(R() * 3) | 0]
          const z = 2 + R() * 4
          if (R() < 0.6)
            ctx.fillRect(cx + (R() - 0.5) * 30, cy + (R() - 0.5) * 18, z, z)
          else
            ctx.fillRect(
              cx + (R() - 0.5) * 30,
              cy + (R() - 0.5) * 18,
              6 + R() * 16,
              2 + R() * 4
            )
        }
        ctx.globalAlpha = 1
        later(tick, 110 + R() * 90)
      }
      tick()
    }

    /* ---- záblesky pozadí ---- */
    const gx = (el: Element) => {
      el.classList.remove(s.gx)
      void (el as HTMLElement).offsetWidth
      el.classList.add(s.gx)
      later(() => el.classList.remove(s.gx), 520)
    }
    const bgGlitch = () => {
      const items = Array.from(faint.children)
      const el = items[(R() * items.length) | 0]
      if (!el) return
      if (el.classList.contains(s.ft)) {
        const old = el.textContent ?? ""
        let nw = WORDS[(R() * WORDS.length) | 0]
        if (nw === old) nw = WORDS[(WORDS.indexOf(nw) + 3) % WORDS.length]
        gx(el)
        later(() => (el.textContent = nw), 180)
        if (R() < 0.5) {
          later(() => {
            gx(el)
            later(() => (el.textContent = old), 180)
          }, 1600 + R() * 1800)
        }
      } else gx(el)
      if (R() < 0.35) {
        const g = board.querySelectorAll("[data-gx]")
        if (g.length) gx(g[(R() * g.length) | 0])
      }
    }

    /* ---- boční nápis: jméno člena problikne pruhy písmen ---- */
    const sideGlitch = (pick?: Member, hov?: boolean) => {
      if (!desk.matches) return
      const list = membersRef.current
      const t = pick || list[(R() * list.length) | 0]
      if (!t) return
      const L = sideV.getBoundingClientRect().height
      vg.textContent = t.name.toUpperCase()
      vg.style.setProperty("--gfs", "100px")
      const len = vg.getBoundingClientRect().height || 1
      vg.style.setProperty(
        "--gfs",
        `${Math.min(
          (100 * L) / len,
          parseFloat(getComputedStyle(sideV).fontSize)
        )}px`
      )
      vg.classList.toggle(s.y, hov ? true : R() < 0.35)
      const steps = hov ? 3 + ((R() * 2) | 0) : 3 + ((R() * 3) | 0)
      let k = 0
      const step = () => {
        if (k++ >= steps) {
          vg.classList.remove(s.on)
          sideV.classList.remove(s.jit)
          return
        }
        const a = R() * 70
        const b = Math.max(0, 100 - a - (8 + R() * 28))
        vg.style.setProperty("--a", `${a}%`)
        vg.style.setProperty("--b", `${b}%`)
        vg.classList.add(s.on)
        sideV.style.setProperty("--jx", `${((R() - 0.5) * 8).toFixed(1)}px`)
        sideV.classList.toggle(s.jit, R() < 0.5)
        later(step, 70 + R() * 120)
      }
      step()
    }

    /* ---- najetí na fotku ---- */
    photos.forEach((ph) => {
      let active = false
      let stop: (() => void) | null = null
      const enter = () => {
        if (active) return
        active = true
        const m = memberOf(ph)
        showName(m.name)
        if (reduced) return
        markFocus()
        if (heavy && desk.matches) stop = glitch(ph)
        sideGlitch(m, true)
        sfx.tick()
      }
      const leave = () => {
        active = false
        hideName()
        stop?.()
        stop = null
      }
      /* Při scrollu fotky podjíždějí pod stojící myší a každá by spustila jméno
         na pozadí i boční nápis (až 70 ms na slabém notebooku). Počká se, až
         stránka dojede, a spustí se jen ta, na které myš zůstala. */
      let wait = 0
      const arrive = () => {
        window.clearTimeout(wait)
        if (!scrolling()) return enter()
        wait = window.setTimeout(() => ph.matches(":hover") && arrive(), 120)
      }
      const depart = () => {
        window.clearTimeout(wait)
        if (active) leave()
      }
      cleanups.push(() => window.clearTimeout(wait))
      on(ph, "pointerenter", arrive)
      on(ph, "pointerleave", depart)
      on(ph, "click", depart)
    })

    /* ---- volnoběh ---- */
    if (heavy && !reduced) {
      const loopIdle = () =>
        later(() => {
          // Hierarchie glitchů (motion/glitch): mikroglitch fotky = dust, jen v klidu.
          if (!busy() && desk.matches && mayIdle("dust")) {
            const free = photos.filter((p) => !p.matches(":hover"))
            if (free.length) micro(free[(R() * free.length) | 0])
          }
          loopIdle()
        }, 1800 + R() * 2600)
      const loopBg = () =>
        later(() => {
          if (!busy() && mayIdle("echo")) bgGlitch()
          loopBg()
        }, 1400 + R() * 2200)
      const loopSide = () =>
        later(() => {
          if (!busy() && mayIdle("echo")) sideGlitch()
          loopSide()
        }, 3200 + R() * 3800)
      loopIdle()
      loopBg()
      loopSide()
    }

    /* ---- paralaxa ---- (jen silný stroj: přepočet desítek prvků při každém pohybu myši) */
    if (heavy && !reduced) {
      const par: { el: HTMLElement | SVGElement; dp: number; rt: number }[] = []
      const list = [
        ...Array.from(board.querySelectorAll<HTMLElement>("[data-par]")),
        hname,
        sideV,
        ...(Array.from(faint.children) as HTMLElement[]),
      ]
      list.forEach((el, k) => {
        const kind = el.dataset?.par
        const dp = faint.contains(el)
          ? -(10 + ((k * 29) % 18))
          : kind === "nt"
          ? 6
          : el === hname
          ? -16
          : kind === "ghost"
          ? -18
          : el === sideV
          ? -10
          : 8 + ((k * 37) % 14)
        par.push({ el, dp, rt: (((k * 53) % 9) - 4) * 0.25 })
      })
      const stopPar = pointerDepth(
        wall,
        (x, y) =>
          par.forEach(({ el, dp, rt }) => {
            el.style.translate = `${(x * dp).toFixed(2)}px ${(y * dp * 0.7).toFixed(2)}px`
            if (rt) el.style.rotate = `${(x * rt).toFixed(2)}deg`
          }),
        { ease: 0.06, active: () => desk.matches && fine.matches }
      )
      const reset = () =>
        par.forEach(({ el }) => {
          el.style.translate = ""
          el.style.rotate = ""
        })
      const onDesk = () => {
        if (!desk.matches) reset()
      }
      desk.addEventListener("change", onDesk)
      cleanups.push(() => {
        stopPar()
        reset()
        desk.removeEventListener("change", onDesk)
      })
    }

    /* ---- míček ---- */
    const fly = board.querySelector<HTMLElement>("[data-fly]")
    const ball = board.querySelector<HTMLElement>("[data-ball]")
    const ovl = board.querySelector<SVGSVGElement>("[data-ovl]")
    const fx = board.querySelector<HTMLElement>("[data-fx]")
    if (heavy && !reduced && fly && ball && ovl && fx && photos.length) {
      type Surf = { el: HTMLElement; kind: "ph" | "nt" }
      const surf = (): Surf[] => [
        ...photos.map((el) => ({ el, kind: "ph" as const })),
        ...notes.map((el) => ({ el, kind: "nt" as const })),
      ]
      const topOf = (sf: Surf, u: number): Pt => {
        const el = sf.el
        const x0 = el.offsetLeft
        const y0 = el.offsetTop
        const w = el.offsetWidth
        const pp = el.firstElementChild as HTMLElement | null
        const h =
          sf.kind === "nt"
            ? pp?.offsetHeight ?? el.offsetHeight
            : el.offsetHeight
        const r =
          ((parseFloat(getComputedStyle(el).getPropertyValue("--r")) || 0) *
            Math.PI) /
          180
        const cx = x0 + w / 2
        const cy = y0 + el.offsetHeight / 2
        const lx = (u - 0.5) * w
        const ly = sf.kind === "nt" ? -el.offsetHeight / 2 : -h / 2
        return {
          x: cx + lx * Math.cos(r) - ly * Math.sin(r),
          y: cy + lx * Math.sin(r) + ly * Math.cos(r) - 9,
        }
      }
      // Skok hraje prohlížeč (motion/ball), ne JS v každém snímku.
      const bb = createBall(ball)
      cleanups.push(() => bb.stop())
      const place = (p: Pt) => bb.place(p)
      const jump = async (a: Pt, b: Pt, dur: number, arcIn: number) => {
        const arc = Math.max(10, Math.min(arcIn, Math.min(a.y, b.y) + 40))
        await bb.jump(a, b, { dur, arc, trail: ovl, trailOpacity: 0.5 })
        sfx.hop(Math.min(1, arc / 150), (b.x / (wall.clientWidth || 1)) * 2 - 1)
        bb.squash(9)
      }
      const trick = (p: Pt, name?: string) => {
        const t = document.createElement("span")
        t.className = s.trick
        t.textContent = name || TRICKS[(R() * TRICKS.length) | 0]
        t.style.left = `${p.x}px`
        t.style.top = `${p.y - 32}px`
        fx.appendChild(t)
        later(() => t.remove(), 1400)
      }
      // Obláčky a křída: pevná sada prvků, žádné vkládání při každém dopadu.
      const puffs = fxPool(fx, s.puff, 9)
      const marks = fxPool(fx, s.chalk, 6)
      cleanups.push(() => {
        puffs.clear()
        marks.clear()
      })
      const dust = (to: Pt) => {
        for (let k = 0; k < 3; k++) {
          const pf = puffs.take()
          pf.style.left = `${to.x}px`
          pf.style.top = `${to.y + 9}px`
          puffs.play(
            pf,
            [
              { opacity: 0.55, transform: "scale(.6)" },
              {
                opacity: 0,
                transform: `translate(${(R() - 0.5) * 30}px,${
                  -6 - R() * 14
                }px) scale(${1.4 + R()})`,
              },
            ],
            { duration: 520 + R() * 300, easing: "cubic-bezier(.16,1,.3,1)" }
          )
        }
        const mk = marks.take()
        const ww = 10 + R() * 14
        mk.style.width = `${ww}px`
        mk.style.left = `${to.x - ww / 2}px`
        mk.style.top = `${to.y + 10}px`
        marks.play(
          mk,
          [{ opacity: 0.4 }, { opacity: 0.4, offset: 0.4 }, { opacity: 0 }],
          { duration: 4200 }
        )
      }

      const run = async () => {
        let S = surf()
        const nPh = photos.length
        const nNt = notes.length
        let ci = Math.min(1, S.length - 1)
        let cu = 0.5
        let cp = topOf(S[ci], cu)
        place(cp)
        ball.style.visibility = "visible"
        while (alive) {
          if (
            busy() ||
            !desk.matches ||
            photos.some((p) => p.matches(":hover"))
          ) {
            await sleep(400)
            S = surf()
            cp = topOf(S[ci], cu)
            place(cp)
            continue
          }
          S = surf()
          const same = R() < 0.18
          let ni = ci
          if (!same) {
            const w = R()
            ni = w < 0.25 && nNt ? nPh + ((R() * nNt) | 0) : (R() * nPh) | 0
            if (ni === ci) ni = (ci + 1) % S.length
          }
          const nu = same
            ? Math.max(0.1, Math.min(0.9, cu + (R() - 0.5) * 0.5))
            : 0.15 + R() * 0.7
          const to = topOf(S[ni], nu)
          const dist = Math.hypot(to.x - cp.x, to.y - cp.y)
          const up = Math.max(0, cp.y - to.y)
          const down = Math.max(0, to.y - cp.y)
          const dur = same ? 430 : Math.min(1100, 380 + dist * 0.55 + up * 0.6)
          const arc = same
            ? 30
            : Math.max(50, Math.min(180, 34 + dist * 0.3)) +
              up * 0.45 -
              down * 0.15
          await jump(cp, to, dur, arc)
          if (!same) {
            if (up > 80) trick(to, R() < 0.5 ? "wall run" : "climb up")
            else if (down > 80) trick(to, R() < 0.5 ? "drop" : "seskok")
            else if (R() < 0.55) trick(to)
          }
          dust(to)
          cp = to
          ci = ni
          cu = nu
          await sleep(same ? 140 + R() * 300 : 220 + R() * 600)
        }
      }
      // Míček až po nástupu (lidé, lístky) — dřív by skákal po prázdné zdi.
      const start = () => {
        const everyone =
          wall.dataset.beats === undefined ||
          !board.querySelector("[data-ph]:not([data-on])")
        if (wall.classList.contains(s.in) && everyone)
          later(
            () => void run(),
            wall.dataset.beats === undefined ? 3300 : 1400
          )
        else later(start, 250)
      }
      start()
    }

    return () => {
      alive = false
      timers.forEach((id) => clearTimeout(id))
      frames.forEach((h) => h.stop())
      cleanups.forEach((fn) => fn())
      fx?.replaceChildren()
      ovl?.replaceChildren()
      hname.replaceChildren()
    }
  }, [wallRef, modalRef, heavy, reduced])

  return { entered }
}
