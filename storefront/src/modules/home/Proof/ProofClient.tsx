"use client"

import { editable } from "@c3studium/valecms/edit"
import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import { type CopyBlock, itemFieldPath, itemText } from "@lib/util/site-copy"
import { useGate } from "@/motion/LoadProvider"
import { useHeavyFx } from "@/providers/PerformanceProvider"

import { useHomeStage } from "../Scroll/context"

import type { ProofClip, ProofReview, ProofSponsor, ProofStat } from "./data"
import { CROWN_PATHS, LOOP_PATHS, NOTE_TORN, PANEL_EDGE, wallLook } from "./geometry"
import Press from "./Press"
import Reviews from "./Reviews"
import s from "./style.module.scss"
import { useProofBeats } from "./useProofBeats"
import { useProofScene } from "./useProofScene"
import { useWallTilt } from "./useWallTilt"

type Props = {
  cisla: CopyBlock | undefined
  psali: CopyBlock | undefined
  sponzori: CopyBlock | undefined
  recenze: CopyBlock | undefined
  stats: ProofStat[]
  clips: ProofClip[]
  sponsors: { sponsors: ProofSponsor[]; demo: boolean }
  reviews: ProofReview[]
}

type Vars = CSSProperties & Record<`--${string}`, string>

/** `editable()` jen tam, kde pole v bloku opravdu je. */
const ed = (block: CopyBlock | undefined, path: string | undefined) => (path ? editable(block, path) : {})

export default function ProofClient({ cisla, psali, sponzori, recenze, stats, clips, sponsors, reviews }: Props) {
  useEditRerender()
  const { go } = useGate()
  const reduced = useSiteReducedMotion()
  const { on: heavy } = useHeavyFx("proof-walls+ball", { kind: "3d", weight: "heavy" })
  /** Desktop s předávkami: pod zdí je scéna HomeStage, bloky zdi mají hloubku (myš). */
  const pin = !!useHomeStage()?.pin && !reduced

  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const mk = `proof-mk-${uid}`
  const rough = `proof-rough-${uid}`

  const refs = {
    panel: useRef<HTMLDivElement>(null),
    cracks: useRef<SVGSVGElement>(null),
    street: useRef<SVGSVGElement>(null),
    scrib: useRef<SVGSVGElement>(null),
    fly: useRef<HTMLDivElement>(null),
    trail: useRef<SVGSVGElement>(null),
    ball: useRef<HTMLDivElement>(null),
    walls: useRef<HTMLDivElement>(null),
    wrow: useRef<HTMLDivElement>(null),
    loop: useRef<SVGSVGElement>(null),
    sheet: useRef<HTMLDivElement>(null),
    card: useRef<HTMLElement>(null),
  }
  const pressRef = useRef<HTMLDivElement>(null)
  const reviewsRef = useRef<HTMLDivElement>(null)
  const headRef = useRef<HTMLDivElement>(null)

  useProofScene(refs, stats, s as unknown as Parameters<typeof useProofScene>[2], { go, reduced, heavy })
  // Natočení za myší jen na silném stroji: proměnná na panelu přepočítá celou zeď
  // při každém pohybu (slabý notebook: 21 snímků a kurzor nestíhal, 17. 12. 2026).
  useWallTilt(refs.panel, { walls: refs.walls, head: headRef, press: pressRef, reviews: reviewsRef }, pin && heavy)
  /* Desktop: sekce se plácají na zeď jedna po druhé, jak se scrolluje (useProofBeats). */
  useProofBeats(
    { panel: refs.panel, press: pressRef, reviews: reviewsRef, wrow: refs.wrow, head: headRef, fly: refs.fly },
    !reduced
  )

  /* Panel na očích: doodly se nakreslí jednou, pás výstřižků běží jen tehdy. */
  const [drawn, setDrawn] = useState(false)
  const [live, setLive] = useState(true)
  useEffect(() => {
    const panel = refs.panel.current
    if (!panel) return
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e) return
        setLive(e.isIntersecting)
        // 35 % panelu — nebo 35 % okna u panelu vyššího než okno (telefon).
        const need = Math.min(e.boundingClientRect.height, e.rootBounds?.height ?? Infinity) * 0.35
        if (e.isIntersecting && e.intersectionRect.height >= need) setDrawn(true)
      },
      { threshold: [0, 0.1, 0.2, 0.35, 0.5] }
    )
    io.observe(panel)
    return () => io.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const small = itemText(cisla, "small", "Aktuální čísla · od 2014")
  const bigword = itemText(cisla, "bigword", "Spojuje")

  return (
    <section id="proof" className={s.root} aria-label="Čísla, zmínky a recenze">
      <div
        ref={refs.panel}
        className={s.panel}
        style={{ "--edge": PANEL_EDGE } as Vars}
        // Při `enter="tear"` sem Scroll/Tear.tsx vloží zbytek utržené předchozí kapitoly.
        data-tear-under=""
        data-drawn={drawn && go ? "true" : "false"}
        data-live={live ? "true" : "false"}
        data-motion={reduced ? "reduced" : undefined}
      >
        <div className={s.tex} aria-hidden="true" />
        <div className={s.grain} aria-hidden="true" />
        <svg className={s.defs} aria-hidden="true" focusable="false">
          <filter id={mk} x="-10%" y="-10%" width="120%" height="120%">
            <feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves={2} seed={8} />
            <feDisplacementMap in="SourceGraphic" scale={2.2} />
          </filter>
          <filter id={rough} x="-5%" y="-60%" width="110%" height="220%">
            <feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves={2} seed={5} />
            <feDisplacementMap in="SourceGraphic" scale={5} />
          </filter>
        </svg>
        <svg ref={refs.cracks} className={s.cracks} aria-hidden="true" />
        <svg ref={refs.street} className={s.street} aria-hidden="true" />

        <Notes cisla={cisla} />

        <svg ref={refs.scrib} className={s.scrib} aria-hidden="true" />
        <div ref={refs.fly} className={s.fly} aria-hidden="true">
          <svg ref={refs.trail} className={s.trail} />
          <div ref={refs.ball} className={s.ball}>
            <i>
              <i />
            </i>
          </div>
        </div>

        {/* 01 · čísla */}
        <div ref={refs.walls} className={s.walls}>
          <div className={s.bigword} aria-hidden="true" {...ed(cisla, itemFieldPath(cisla, "bigword"))}>
            {bigword}
          </div>
          <svg
            ref={refs.loop}
            className={`${s.doo} ${s.dooYellow} ${s.dooD2} ${s.loop}`}
            viewBox="0 0 200 90"
            preserveAspectRatio="none"
            filter={`url(#${mk})`}
            aria-hidden="true"
          >
            <path className={s.dooStroke} pathLength={1} d={LOOP_PATHS.b} />
            <path className={s.dooThin} pathLength={1} d={LOOP_PATHS.s} />
          </svg>
          <ul ref={refs.wrow as React.RefObject<HTMLUListElement | null> as never} className={s.wrow}>
            {stats.map((st, i) => {
              const look = wallLook(i)
              return (
                <li
                  key={`${st.n}-${i}`}
                  className={st.y ? `${s.wall} ${s.wallYellow}` : s.wall}
                  style={{ "--lw": look.lw, "--bx": look.bx, "--by": look.by, "--top": look.top } as Vars}
                >
                  <svg className={s.wallCracks} aria-hidden="true" />
                  <span className={s.num} data-n="">
                    <span {...ed(cisla, st.paths.n)}>{st.n}</span>
                    {st.unit ? <sub {...ed(cisla, st.paths.unit)}>{st.unit}</sub> : null}
                  </span>
                  <span className={s.label} {...ed(cisla, st.paths.label)}>
                    {st.label}
                  </span>
                  <span className={s.order} aria-hidden="true">
                    {String(i + 1).padStart(2, "0")}
                  </span>
                </li>
              )
            })}
          </ul>
          <div className={s.floor} aria-hidden="true" />
        </div>

        {/* Nadpis se na zeď píše (useProofBeats): data-write = text, který se napíše. */}
        <div ref={headRef} className={s.head} data-write-group="">
          <small className={s.kicker} data-write="" {...ed(cisla, itemFieldPath(cisla, "small"))}>
            {small}
          </small>
          <h2 className={s.title}>
            <svg
              className={`${s.doo} ${s.dooYellow} ${s.crown}`}
              viewBox="0 0 62 46"
              filter={`url(#${mk})`}
              aria-hidden="true"
            >
              <path className={s.dooStroke} pathLength={1} d={CROWN_PATHS.b} />
              <path className={s.dooThin} pathLength={1} d={CROWN_PATHS.s} />
            </svg>
            <span data-write="" {...editable(cisla, "title")}>
              {cisla?.title?.trim() || "Pohyb"}
            </span>
            <br />
            <span data-write="" {...editable(cisla, "headline")}>
              {cisla?.headline?.trim() || "v číslech"}
            </span>
            <i className={s.dot} aria-hidden="true" data-write="pop" />
          </h2>
          <svg className={s.brush} viewBox="0 0 420 30" preserveAspectRatio="none" aria-hidden="true" data-write="sweep">
            <path d="M6 22 C 120 12, 260 8, 414 6" strokeWidth={10} filter={`url(#${rough})`} />
            <path d="M40 27 C 150 20, 270 17, 380 15" strokeWidth={3} filter={`url(#${rough})`} opacity={0.7} />
          </svg>
        </div>

        {/* 02 · Psali o nás */}
        <Press
          ref={pressRef}
          sheetRef={refs.sheet}
          block={psali}
          clips={clips}
          sponsorBlock={sponzori}
          sponsors={sponsors.sponsors}
          sponsorsDemo={sponsors.demo}
          mk={mk}
        />

        {/* 03 · recenze */}
        <Reviews
          ref={reviewsRef}
          cardRef={refs.card}
          block={recenze}
          reviews={reviews}
          mk={mk}
          reduced={reduced}
        />
      </div>
    </section>
  )
}

/* ──────────────── lístek na zdi (dekorace; z původních čtyř zůstal jeden) ── */

type NoteProps = { cisla: CopyBlock | undefined; n: number; small: string; fallback: ReactNode }

/** Text lístku: ze Studia holý text (zalomení řádků zůstanou), jinak bohatá záloha z prototypu. */
function NoteText({ cisla, n, small, fallback }: NoteProps) {
  const label = `note.${n}`
  const text = itemText(cisla, label, "")
  return (
    <>
      <small {...ed(cisla, itemFieldPath(cisla, label, "note"))}>{itemText(cisla, label, small, "note")}</small>
      {text ? <span {...ed(cisla, itemFieldPath(cisla, label))}>{text}</span> : fallback}
    </>
  )
}

function Notes({ cisla }: { cisla: CopyBlock | undefined }) {
  return (
    <>
      <div className={`${s.note} ${s.noteRead}`} aria-hidden="true" data-beat="note">
        <svg className={s.noteArrow} viewBox="0 0 60 50">
          <path d="M8 48 C 4 30, 18 14, 40 8 M30 4 L41 8 L33 17" />
        </svg>
        <span className={s.noteReadIn} style={{ "--nt": NOTE_TORN.read } as Vars}>
          <NoteText
            cisla={cisla}
            n={3}
            small="Přečti si"
            fallback={
              <>
                Článek z Deníku —
                <br />
                Theo v novinách! <span className={s.check}>★</span>
              </>
            }
          />
        </span>
        <i className={s.noteReadTape} data-beat="note-tape" />
      </div>
    </>
  )
}
