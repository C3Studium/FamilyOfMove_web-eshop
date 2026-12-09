/**
 * Shared clock — every animation loop on the site runs here, in one frame.
 *
 * Built on framer-motion's frame loop, which already carries Lenis, `useScroll`,
 * springs and every `motion` animation. So the whole site is one requestAnimationFrame,
 * and scroll, scenes and the ball read and write in the same frame.
 *
 * Three lanes:
 *
 *   smooth  what the eye follows — ball, cursor, parallax, reveals, preloader.
 *           Display rate on the high tier (120 / 144 Hz), 60 elsewhere (evenly paced:
 *           every n-th display frame, so a 144 Hz panel gets a steady 72, not 48/72 jitter).
 *   film    backdrop scene, canvas films — deliberately 24 fps (12 on the low tier).
 *   glitch  stepped glitches, grain, timecodes — 24 fps (12 on mid / low).
 *
 * A subscriber returns `false` to sleep (nothing to draw); `wake()` restarts it.
 * With an element it only runs while that element is on screen. When nobody is
 * awake the clock removes itself from the frame loop: an idle page costs nothing.
 *
 * Watchdog: if frames take more than 1.6× the display interval for ~2 s while
 * something animates, the tier drops one step (high → mid → low; low also stamps
 * data-fx="reduced", which stills the scenes and idle glitches).
 */
import { cancelFrame, frame } from "framer-motion"

import { demote as demoteEffects } from "@lib/hooks/use-shaders-enabled"

import { demoteTier, getTier, type Tier } from "./tier"

export type Lane = "smooth" | "film" | "glitch"
/** `now` = performance.now() of the frame, `dt` = ms since this subscriber last ran (clamped). */
export type TickFn = (now: number, dt: number) => boolean | void

const FPS: Record<Tier, Record<Lane, number>> = {
  high: { smooth: 0, film: 24, glitch: 24 },
  mid: { smooth: 60, film: 24, glitch: 12 },
  low: { smooth: 60, film: 12, glitch: 12 },
}

export const laneFps = (lane: Lane) => FPS[getTier()][lane]

type Sub = {
  fn: TickFn
  lane: Lane
  awake: boolean
  visible: boolean
  last: number
  next: number
  el?: Element
}

export type TickHandle = {
  wake(): void
  sleep(): void
  stop(): void
}

const subs = new Set<Sub>()
let running = false
let frameNo = 0
/** Display frame interval, smoothed (ms). */
let displayMs = 1000 / 60
let lastStamp = 0

/* ── visibility of subscriber elements, one shared observer ── */
const byEl = new Map<Element, Set<Sub>>()
let io: IntersectionObserver | null = null
const observer = () =>
  (io ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        byEl.get(e.target)?.forEach((s) => {
          s.visible = e.isIntersecting
          if (s.visible && s.awake) start()
        })
      }
    },
    { rootMargin: "120px 0px" }
  ))

/* ── watchdog ── */
const WARMUP_MS = 1500
/**
 * Načítání stránky (hydratace, fonty, dekódování fotek, opona) zpomalí každý
 * stroj. Dřív se měřilo od prvního snímku a Arc — snímky nosí méně pravidelně
 * než Chrome — spadl kvůli tomu na „low" hned při načtení: scény stály,
 * filmové animace jely 12 fps.
 */
const LOAD_GRACE_MS = 4000
/** Dolů až po dvou pomalých oknech za sebou (~4 s), jeden zásek nestačí. */
const STRIKES = 2
let watchFrom = -1
let slow = 0
let seen = 0
let strikes = 0

/** Shortest display interval seen = the panel's real rate (the average drifts on a slow machine). */
let bestMs = 1000 / 60

function watch(dt: number, now: number) {
  if (watchFrom < 0) watchFrom = now + LOAD_GRACE_MS
  if (now < watchFrom || dt > 250) return
  // Okno na pozadí nebo bez fokusu prohlížeč smí přiškrtit — to o stroji nic neříká.
  if (document.hidden || !document.hasFocus()) return
  seen++
  // high: can't hold the panel's rate → cap to 60 (evenly paced). mid: under 40 fps → low.
  const limit = getTier() === "high" ? Math.max(bestMs * 1.6, 9) : 25
  if (dt > limit) slow++
  if (seen < 120) return
  if (slow / seen > 0.5) {
    if (++strikes >= STRIKES) {
      strikes = 0
      const t = demoteTier()
      if (t === "low") demoteEffects("runtime-frame-budget")
      watchFrom = now + WARMUP_MS
    }
  } else {
    strikes = 0
  }
  seen = slow = 0
}

function process({ timestamp: now }: { timestamp: number }) {
  frameNo++
  const dt = lastStamp ? now - lastStamp : displayMs
  lastStamp = now
  if (dt > 0 && dt < 100) {
    displayMs += (dt - displayMs) * 0.05
    if (frameNo > 30) bestMs = Math.min(bestMs, displayMs)
  }
  watch(dt, now)

  const tier = getTier()
  let any = false
  /** something on the smooth lane is awake → stay on every display frame */
  let smooth = false
  /** earliest due time of the 24 / 12 fps subscribers */
  let due = Infinity
  // snapshot:a subscriber added during this pass (a one-shot scheduling its next
  // frame) starts on the next frame — iterating the live Set would run it again now, forever
  Array.from(subs).forEach((s) => {
    if (!s.awake || !s.visible || !subs.has(s)) return
    any = true
    const fps = FPS[tier][s.lane]
    if (fps) {
      if (s.lane === "smooth") {
        // even pacing: every n-th display frame
        const n = Math.max(1, Math.round(1000 / fps / displayMs))
        if (frameNo % n) return
      } else {
        // One shared grid for every 24 / 12 fps subscriber (12 = every other 24 step):
        // they all draw in the same display frame, and the gaps between are empty, so
        // the clock can leave the frame loop for them (see the end of the pass).
        // Up to one display frame early is fine at 24 fps, and means the frame the
        // clock comes back on (below) is the one that draws.
        const iv = 1000 / fps
        const at = now + displayMs * 0.95
        if (at < s.next) return
        s.next = (Math.floor(at / iv) + 1) * iv
      }
    }
    const sdt = s.last ? Math.min(100, now - s.last) : displayMs
    s.last = now
    let go: boolean | void
    try {
      go = s.fn(now, sdt)
    } catch (err) {
      // One broken subscriber must not stop the clock (and every animation on the site with it).
      subs.delete(s)
      console.error("[ticker]", err)
      return
    }
    if (go === false) {
      s.awake = false
      s.last = 0
    }
  })
  // after the pass: who is still awake (incl. added / woken during it), and when is the next film frame
  any = false
  subs.forEach((s) => {
    if (!s.awake || !s.visible) return
    any = true
    if (s.lane === "smooth" || !FPS[tier][s.lane]) smooth = true
    else due = Math.min(due, s.next)
  })
  if (!any) return stop()
  // Only 24 / 12 fps work left: leave the frame loop and come back just under one
  // display frame before the next step is due — the next vsync after the timer then
  // lands inside the step's tolerance, so the first frame back is the one that draws.
  // The browser renders 24 frames a second for a 24 fps film, not the panel's 60 / 144
  // (each of those is a full style + paint + commit).
  if (!smooth && due > now + displayMs * 2) {
    stop()
    resumeTimer = window.setTimeout(() => {
      resumeTimer = 0
      start()
    }, Math.max(0, due - now - displayMs * 0.9))
    return
  }
  // Next frame, one at a time — not framer's keepAlive: that re-queues the job before
  // running it, so every stop would still cost the browser one empty frame.
  frame.update(process)
}

let resumeTimer = 0

function start() {
  if (running || typeof window === "undefined") return
  if (resumeTimer) {
    clearTimeout(resumeTimer)
    resumeTimer = 0
  }
  running = true
  lastStamp = 0
  if (!watchFrom) watchFrom = performance.now() + WARMUP_MS
  frame.update(process)
}

function stop() {
  if (!running) return
  running = false
  cancelFrame(process)
}

/**
 * Run `fn` on a lane. Starts awake.
 *
 *   const h = tick((now, dt) => { …; return moving }, { lane: "smooth", el: section })
 *   h.wake()   // after input
 *   h.stop()   // on unmount
 */
export function tick(fn: TickFn, opts: { lane: Lane; el?: Element | null; awake?: boolean }): TickHandle {
  const s: Sub = { fn, lane: opts.lane, awake: opts.awake ?? true, visible: true, last: 0, next: 0, el: opts.el ?? undefined }
  subs.add(s)
  if (s.el) {
    s.visible = false
    let set = byEl.get(s.el)
    if (!set) byEl.set(s.el, (set = new Set()))
    set.add(s)
    observer().observe(s.el)
  }
  if (s.awake) start()
  return {
    wake() {
      if (!subs.has(s)) return
      if (!s.awake) {
        s.awake = true
        s.last = 0
        s.next = 0
      }
      start()
    },
    sleep() {
      s.awake = false
      s.last = 0
    },
    stop() {
      subs.delete(s)
      if (s.el) {
        const set = byEl.get(s.el)
        set?.delete(s)
        if (set && !set.size) {
          byEl.delete(s.el)
          io?.unobserve(s.el)
        }
      }
    },
  }
}

/** Frame-rate independent easing toward a target: `k` is the per-frame factor at 60 fps. */
export const follow = (k: number, dt: number) => 1 - Math.pow(1 - k, dt / (1000 / 60))
