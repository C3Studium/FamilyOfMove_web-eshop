"use client"

import { useSpring } from "framer-motion"
import { type RefObject, useEffect } from "react"

import { SPRING } from "@/motion/tokens"

import { useChapter, useHomeStage } from "../Scroll/context"

/**
 * Tým jako filmová sekvence (jen režim `pin` — desktop / tablet na šířku).
 *
 * Sekce dojede a stojí; scroll pak promítá:
 *
 *   0 · první člověk už velký uprostřed (na něj se otevře clona), nadpis
 *   1…N · jeden člověk po druhém: fotka se objeví velká a rovná uprostřed
 *         („tohle je Raff"), chvíli drží, pak se zmenší, natočí a odletí na své
 *         místo na nástěnce; teprve potom se k ní přilepí lístek se jménem
 *   konec · všichni visí na zdi — nástěnka jako kontaktní arch
 *
 * Vždy se hýbe jen jedna fotka. Pohyb jede na pružině (SPRING.follow).
 * Píše jednotlivé vlastnosti `translate` / `scale` / `rotate` / `opacity` /
 * `z-index`; přechody z CSS po dobu filmu vypíná `data-film` na zdi.
 */

/** Scroll na úvod a na jednoho člověka (podíl výšky okna). */
const INTRO_VH = 0.35
const PER_VH = 0.55

const seg = (t: number, a: number, b: number) => Math.max(0, Math.min(1, (t - a) / (b - a)))
const out = (x: number) => 1 - Math.pow(1 - x, 3)
const inOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)

export function useTeamFilm(wallRef: RefObject<HTMLElement | null>, count: number, enabled: boolean) {
  const chapter = useChapter()
  const stage = useHomeStage()
  const vh = stage?.vh ?? 0
  const setTrack = chapter?.setTrack
  const on = enabled && !!stage?.pin && vh > 0 && count > 0

  useEffect(() => {
    if (!setTrack) return
    setTrack(on ? (vh * (INTRO_VH + PER_VH * count)) / 1.5 : 0)
    return () => setTrack(0)
  }, [setTrack, on, vh, count])

  const track = chapter?.track
  const t = useSpring(0, SPRING.follow)
  useEffect(() => {
    if (!track) return
    t.set(track.get())
    return track.on("change", (v) => t.set(v))
  }, [track, t])

  useEffect(() => {
    const wall = wallRef.current
    const board = wall?.querySelector<HTMLElement>("[data-board]")
    if (!wall || !board) return
    const photos = Array.from(board.querySelectorAll<HTMLElement>("[data-ph]")).sort(
      (a, b) => Number(a.dataset.ph) - Number(b.dataset.ph)
    )
    const notes = new Map(
      Array.from(board.querySelectorAll<HTMLElement>("[data-nt]")).map((n) => [Number(n.dataset.nt), n])
    )

    const clear = () => {
      delete wall.dataset.film
      photos.forEach((p) => {
        p.style.translate = ""
        p.style.scale = ""
        p.style.rotate = ""
        p.style.opacity = ""
        p.style.zIndex = ""
      })
      notes.forEach((n) => (n.style.opacity = ""))
    }
    if (!on || !chapter?.trackOn) {
      clear()
      return
    }
    wall.dataset.film = ""

    /* Geometrie „velkého záběru" — z rozměrů bez transformací (offset*). */
    type Shot = { dx: number; dy: number; s: number; r: number }
    let shots: Shot[] = []
    const measure = () => {
      const bw = board.clientWidth
      const bh = board.clientHeight
      shots = photos.map((p) => {
        const w = p.offsetWidth || 1
        const h = p.offsetHeight || 1
        const s = Math.max(1, Math.min((bh * 0.74) / h, (bw * 0.5) / w))
        const r = parseFloat(getComputedStyle(p).getPropertyValue("--r")) || 0
        return { dx: bw * 0.56 - (p.offsetLeft + w / 2), dy: bh * 0.5 - (p.offsetTop + h / 2), s, r }
      })
    }
    measure()
    const ro = new ResizeObserver(() => {
      measure()
      paint(t.get())
    })
    ro.observe(board)

    const n = photos.length
    const intro = INTRO_VH / (INTRO_VH + PER_VH * n)
    const L = (1 - intro) / n

    function paint(v: number) {
      photos.forEach((p, i) => {
        const a = intro + i * L
        const u = seg(v, a, a + L)
        const shot = shots[i]
        // příchod (0–0,18) → drží (do 0,55) → odlet na místo (0,55–0,95).
        // První člověk už stojí v záběru od začátku — clona (Scroll/Gate)
        // se otevírá na něj, ne na prázdnou zeď.
        const lead = i === 0
        const appear = lead ? 1 : out(seg(u, 0, 0.18))
        const f = v >= a + L ? 0 : 1 - inOut(seg(u, 0.55, 0.95))
        const shown = lead || v > a ? appear : 0
        const grow = 0.9 + 0.1 * appear
        const sc = 1 + (shot.s - 1) * f
        p.style.opacity = String(shown.toFixed(3))
        p.style.translate = `${(shot.dx * f).toFixed(1)}px ${(shot.dy * f + 24 * (1 - appear)).toFixed(1)}px`
        p.style.scale = String((sc * (f > 0 ? grow : 1)).toFixed(4))
        p.style.rotate = `${(-shot.r * f).toFixed(2)}deg`
        p.style.zIndex = f > 0.001 && shown > 0 ? "40" : ""
        const note = notes.get(Number(p.dataset.ph))
        if (note) note.style.opacity = String(seg(u, 0.9, 1).toFixed(3))
      })
    }

    paint(t.get())
    const off = t.on("change", paint)
    return () => {
      off()
      ro.disconnect()
      clear()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, chapter?.trackOn, t, count])
}
