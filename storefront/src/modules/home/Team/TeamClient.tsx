"use client"

import { editable } from "@c3studium/valecms/edit"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import type { CopyBlock } from "@lib/util/site-copy"
import { useGate } from "@/motion/LoadProvider"
import { useHeavyFx } from "@/providers/PerformanceProvider"
import Image from "next/image"
import type { CSSProperties } from "react"
import { useCallback, useEffect, useRef } from "react"

import { setAboutStart } from "@modules/about/start"
import { preloadAbout } from "@modules/layout/FomChrome/About"
import { useChrome } from "@modules/layout/FomChrome/context"

import Faint, { ROUGH_FILTER_ID } from "./Faint"
import { MAP, SLOTS, torn, type Member } from "./data"
import { usePhonePin } from "./usePhonePin"
import { usePassRush } from "./rush"
import { useTeamWall } from "./useTeamWall"
import s from "./style.module.scss"

type Props = {
  block: CopyBlock | null
  side: string
  headline: string
  small: string
  members: Member[]
}

type Vars = CSSProperties & Record<`--${string}`, string | number>

const ed = (block: CopyBlock | null, field?: string) =>
  block && field ? editable(block, field) : {}

const EDGE = torn(77, 0.9, 30)
const CROWN = "M6 58 L 12 10 L 32 38 L 50 4 L 68 38 L 88 10 L 94 58 Z"

export default function TeamClient({ block, side, headline, small, members }: Props) {
  useEditRerender()
  const { go } = useGate()
  const reduced = useSiteReducedMotion()
  const { on: heavy } = useHeavyFx("team-wall+ball", { kind: "2d", weight: "heavy" })

  const rootRef = useRef<HTMLElement>(null)
  const wallRef = useRef<HTMLDivElement>(null)
  // Okno člena = okno „O nás" (3D prstenec), natočené na kliknutého člověka.
  // (TeamModal.tsx se tu už nepoužívá.) Nástěnka se pod ním zastaví sama —
  // stránka je zamčená a mimo obraz.
  const modalRef = useRef(-1)
  const { show } = useChrome()

  const shown = members.slice(0, SLOTS.length)

  const { entered } = useTeamWall({
    wallRef,
    members: shown,
    modalRef,
    heavy,
    reduced,
    go,
  })

  // telefon naležato: připnutá sekce, nástěnka se posouvá po dráze
  usePhonePin(rootRef, wallRef)
  // jinde (mřížka bez přišpendlení): za polovinou průchodu sekcí se nástup zrychlí
  usePassRush(
    rootRef,
    wallRef,
    () =>
      window.matchMedia("(min-width: 480px) and (max-height: 520px) and (orientation: landscape)").matches ||
      wallRef.current?.dataset.beats !== undefined
  )

  const openMember = useCallback(
    (i: number) => {
      const m = shown[i]
      if (!m) return
      setAboutStart({ id: m.id, name: m.name })
      show("about", wallRef.current?.querySelector<HTMLElement>(`[data-ph="${i}"]`) ?? null)
    },
    [shown, show]
  )

  // okno „O nás" se stahuje líně — přednačíst, jakmile je nástěnka blízko
  useEffect(() => {
    if (entered) preloadAbout()
  }, [entered])

  return (
    <section ref={rootRef} id="tym" className={s.root} aria-labelledby="tym-title">
      <svg width="0" height="0" className={s.defs} aria-hidden="true">
        <filter id={ROUGH_FILTER_ID}>
          <feTurbulence baseFrequency=".04" numOctaves={2} seed={4} />
          <feDisplacementMap in="SourceGraphic" scale={9} />
        </filter>
      </svg>

      <div
        ref={wallRef}
        className={`${s.wall} ${entered ? s.in : ""}`}
        style={{ "--edge": EDGE } as Vars}
      >
        <div className={s.grain} aria-hidden="true" />
        <div className={s.grid} aria-hidden="true" />
        <div className={`${s.hname} ${s.par}`} data-hname aria-hidden="true" />
        <Faint />

        <div className={s.inner} data-pin-inner>
          <div className={s.side} data-pin-side>
            <span className={`${s.v} ${s.par}`} data-side {...ed(block, block ? "title" : undefined)}>
              {side}
            </span>
            <span className={s.vg} data-vg aria-hidden="true" />
          </div>

          <div className={s.board} data-board>
            <div className={`${s.l} ${s.head} ${s.par}`} data-par>
              <h2 id="tym-title">
                <span {...ed(block, block?.headline ? "headline" : undefined)}>{headline}</span>
                <span className={s.dot} aria-hidden="true" />
              </h2>
              <small {...ed(block, block?.body ? "body" : undefined)}>{small}</small>
            </div>
            {shown.map((m, i) => {
              const slotIndex = MAP[i]
              const slot = SLOTS[slotIndex]
              const label = [m.full || m.name, m.role].filter(Boolean).join(" – ")
              return (
                <PhotoAndNote
                  key={m.id + i}
                  member={m}
                  index={i}
                  order={i}
                  slotIndex={slotIndex}
                  slot={slot}
                  label={label}
                  gone={false}
                  block={block}
                  onOpen={openMember}
                />
              )
            })}

            <svg className={`${s.l} ${s.mk} ${s.par}`} data-par data-gx style={{ left: "94.5%", top: "6%", width: "5%", color: "var(--fom-acid)" }} viewBox="0 0 100 64" aria-hidden="true">
              <path pathLength={1} strokeWidth={5} d={CROWN} />
            </svg>
            <div className={`${s.l} ${s.cnote} ${s.par}`} data-par style={{ left: "90.5%", top: "68%", "--nc": torn(55, 3, 5) } as Vars} aria-hidden="true">
              <small>Trénink</small>
              <b>
                Út + Čt 17:00
                <br />
                nezapomeň vodu!
              </b>
            </div>
            <div className={`${s.l} ${s.snote} ${s.par}`} data-par style={{ left: "44%", top: "-1%", transform: "rotate(-3deg)", "--nc": torn(56, 3, 5) } as Vars} aria-hidden="true">
              <span className={s.tp} />
              <small>Cíl na jaro</small>
              <b>
                precision 2,4 m ✓
                <br />
                kong do préca
              </b>
            </div>
            <span className={`${s.l} ${s.star} ${s.par}`} data-par data-gx style={{ left: "59%", top: "3%" }} aria-hidden="true">
              ✱
            </span>
            <span className={`${s.l} ${s.corner} ${s.par}`} data-par style={{ left: "63%", top: "-3%" }} aria-hidden="true">
              04 / 2012 · PÍSEK
            </span>

            {/* Míček skáče po horních hranách fotek a lístečků */}
            <div className={s.fly} data-fly aria-hidden="true">
              <svg className={s.ovl} data-ovl />
              <div className={s.ball} data-ball>
                <i>
                  <i />
                </i>
              </div>
              <div className={s.fx} data-fx />
            </div>
          </div>
        </div>
      </div>

    </section>
  )
}

function PhotoAndNote({
  member: m,
  index: i,
  order,
  slotIndex,
  slot,
  label,
  gone,
  block,
  onOpen,
}: {
  member: Member
  index: number
  /** Pořadí nástupu (fotky přiletí jedna po druhé). */
  order: number
  slotIndex: number
  slot: (typeof SLOTS)[number]
  label: string
  gone: boolean
  block: CopyBlock | null
  onOpen: (i: number) => void
}) {
  const nameField = m.item === null ? undefined : `items.${m.item}.label`
  // CMS nemá pole „co dělá" — známý člen ho má z kódu, jinak „Stará se o …".
  const care = m.facts.find(([k]) => k === "Stará se o")?.[1]
  const does = m.does || (care ? `Stará se o ${care}.` : "")
  const noteField = m.item === null ? undefined : `items.${m.item}.lead`
  const vars: Vars = {
    "--x": `${slot.x}%`,
    "--y": `${slot.y}%`,
    "--w": `${slot.w}%`,
    "--h": `${slot.h}%`,
    "--z": slot.z,
    "--r": `${slot.r}deg`,
    "--op": m.op,
    "--ar": `${(slot.w * 1109) / (slot.h * 730)}`,
    "--d": `${(1.45 + order * 0.2).toFixed(2)}s`,
    "--sx": order % 2 ? -1 : 1,
    "--fc": torn(i + 11, 0.9, 14),
    "--ic": torn(i + 21, 0.6, 14),
  }
  return (
    <>
      <button
        type="button"
        className={`${s.l} ${s.ph} ${gone ? s.gone : ""}`}
        data-ph={i}
        data-i={i}
        data-slot={slotIndex}
        aria-label={label}
        aria-haspopup="dialog"
        data-cursor="kdo to je?"
        style={vars}
        onClick={() => onOpen(i)}
      >
        <span className={s.shd}>
          <i />
        </span>
        <span className={s.fr} />
        <span className={s.im} data-im>
          <Image
            src={m.img}
            alt=""
            fill
            // sloty 0 a 3 jdou na tabletu na výšku přes oba sloupce (style.module.scss)
            sizes={`(orientation: landscape) and (min-width: 900px) 40vw, (min-width: 600px) ${slotIndex === 0 || slotIndex === 3 ? "92vw" : "46vw"}, 92vw`}
            style={{ objectPosition: m.op }}
          />
        </span>
        <canvas className={s.gl} data-gl />
        {slot.tp.map(([x, y, r], k) => (
          <span key={k} className={s.tp} style={{ "--tx": `${x}%`, "--ty": `${y}%`, "--tr": `${r}deg` } as Vars} />
        ))}
        <span className={`${s.mnote} ${i === 0 ? s.y : ""}`}>
          <b>{m.name}</b>
          {m.note ? <s>{m.note}</s> : null}
        </span>
      </button>
      <div
        className={`${s.l} ${s.nt} ${s.par} ${i === 0 ? s.y : ""}`}
        data-par="nt"
        data-nt={i}
        data-i={i}
        style={
          {
            "--x": `${slot.n[0]}%`,
            "--y": `${slot.n[1]}%`,
            "--r": `${slot.n[2]}deg`,
            "--d": `${(1.45 + order * 0.2).toFixed(2)}s`,
          } as Vars
        }
        aria-hidden="true"
      >
        <div className={s.pp} style={{ "--nc": torn(i + 40, 3, 5) } as Vars}>
          <b {...ed(block, nameField)}>{m.name}</b>
          {m.note ? <s {...ed(block, noteField)}>{m.note}</s> : null}
          {/* Najetí na fotku: lístek se rozbalí — role a co v týmu dělá. */}
          {m.role || does ? (
            <span className={s.more}>
              <span>
                {m.role ? <em>{m.role}</em> : null}
                {does ? <span>{does}</span> : null}
              </span>
            </span>
          ) : null}
        </div>
        <span className={s.tp} style={{ "--tr": `${slot.n[2] * -1.5}deg` } as Vars} />
      </div>
    </>
  )
}
