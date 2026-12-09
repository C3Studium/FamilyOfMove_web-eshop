"use client"

import { editable } from "@c3studium/valecms/edit"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import { useScrollLock } from "@lib/hooks/use-scroll-lock"
import type { CopyBlock } from "@lib/util/site-copy"
import Image from "next/image"
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useMotionValue, useSpring } from "framer-motion"

import StreetScene from "@modules/street-scene"
import { SCENE_WORDS } from "@modules/street-scene/words"
import { sfx } from "@/motion/sound/engine"

import { IMAGE_SIZE, Z, cutBox, torn, type Member } from "./data"
import m from "./modal.module.scss"

/**
 * Okno člena týmu: karta se z nástěnky „vytrhne" (FLIP z fotky), rozloží se
 * do vrstev ve 3D a naklání se za myší; vedle karta s fakty, „staty", bio
 * a odkazy. Esc zavře, šipky listují, fokus se vrací na fotku.
 */

type Phase = "closed" | "opening" | "ready" | "leaving" | "entering" | "closing" | "returning"

type Vars = CSSProperties & Record<`--${string}`, string | number>

const SUBT = torn(3, 3, 6)
const OUT = "cubic-bezier(.16,1,.3,1)"
const EASE = "cubic-bezier(.76,0,.24,1)"
const pad = (n: number) => String(n).padStart(2, "0")

const DOOD: Record<string, { style: CSSProperties; viewBox: string; d: string }> = {
  crown: { style: { left: "52%", top: "2%", width: "26%", height: "16%" }, viewBox: "0 0 100 60", d: "M6 54 L 12 10 L 32 36 L 50 4 L 68 36 L 88 10 L 94 54 Z" },
  loop: {
    style: { left: "6%", top: "6%", width: "40%", height: "24%" },
    viewBox: "0 0 160 90",
    d: "M10 70 C 30 10, 90 0, 120 30 C 150 60, 100 90, 80 60 C 60 30, 110 10, 150 20",
  },
  arrows: { style: { left: "60%", top: "6%", width: "34%", height: "22%" }, viewBox: "0 0 120 80", d: "M10 70 C 40 60, 70 40, 100 12 M 82 10 L 102 10 L 100 30" },
}

const FOCUSABLE = 'a[href],button:not([disabled]),[tabindex]:not([tabindex="-1"])'

type Props = {
  members: Member[]
  /** Otevřený člen, -1 = zavřeno. Řídí rodič, mění se přes onChange / onClosed. */
  index: number
  side: string
  block: CopyBlock | null
  reduced: boolean
  heavy: boolean
  source: (i: number) => HTMLElement | null
  onChange: (i: number) => void
  onClosed: () => void
}

export default function TeamModal({ members, index, side, block, reduced, heavy, source, onChange, onClosed }: Props) {
  useEditRerender()
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [phase, setPhase] = useState<Phase>("closed")
  const phaseRef = useRef<Phase>("closed")
  phaseRef.current = phase
  const indexRef = useRef(index)
  indexRef.current = index

  const rootRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const bignameRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const srcRef = useRef<HTMLElement | null>(null)
  const timer = useRef<number>(0)

  useEffect(() => setHost(document.body), [])
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const open = index >= 0
  useScrollLock(open)
  // Zvuky: nástěnka a zbytek stránky pod oknem mlčí, hraje jen okno; zavřením se vrátí.
  useEffect(() => (open ? sfx.muteSite() : undefined), [open])

  const t = open ? members[index] : undefined
  const ready = phase === "ready"
  const dur = (ms: number) => (reduced ? 1 : ms)

  const flash = useCallback(() => {
    const f = stageRef.current?.querySelector<HTMLElement>("[data-flash]")
    f?.animate([{ opacity: 0 }, { opacity: 0.7, offset: 0.15 }, { opacity: 0, offset: 0.3 }, { opacity: 0.4, offset: 0.45 }, { opacity: 0 }], {
      duration: dur(420),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduced])

  /** Transformace, která položí plochu okna přes fotku na nástěnce. */
  const toSource = useCallback((src: HTMLElement) => {
    const stage = stageRef.current!
    const im = src.querySelector("[data-im]") ?? src
    stage.style.transform = "none"
    const a = im.getBoundingClientRect()
    const b = stage.getBoundingClientRect()
    const r = parseFloat(src.style.getPropertyValue("--r")) || 0
    if (!b.width || !b.height) return "none"
    return `translate(${a.left - b.left}px,${a.top - b.top}px) scale(${a.width / b.width},${a.height / b.height}) rotate(${r}deg)`
  }, [])

  /* Otevření: FLIP z fotky do okna. */
  useLayoutEffect(() => {
    if (index < 0 || phaseRef.current !== "closed") return
    const stage = stageRef.current
    const src = source(index)
    srcRef.current = src
    setPhase("opening")
    closeRef.current?.focus({ preventScroll: true })
    if (!stage) return
    const from = src ? toSource(src) : "translateY(30px) scale(.9)"
    const anim = stage.animate(
      [
        { transformOrigin: "0 0", transform: from },
        { transformOrigin: "0 0", transform: "none" },
      ],
      { duration: dur(780), easing: OUT }
    )
    anim.onfinish = () => {
      if (indexRef.current < 0) return
      flash()
      setPhase("ready")
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index])

  /* Listování: nový člen vjede z druhé strany. */
  const dirRef = useRef(1)
  useLayoutEffect(() => {
    if (index < 0 || phaseRef.current !== "entering") return
    const stage = stageRef.current
    srcRef.current = source(index)
    if (!stage) return
    stage.getAnimations().forEach((a) => a.cancel())
    const d = dirRef.current
    const anim = stage.animate(
      [
        { transform: `translateX(${d * 60}px) rotate(${d * 4}deg)`, opacity: 0 },
        { transform: "none", opacity: 1 },
      ],
      { duration: dur(560), easing: OUT }
    )
    anim.onfinish = () => {
      flash()
      setPhase("ready")
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index])

  const go = useCallback(
    (d: number) => {
      if (phaseRef.current !== "ready" || members.length < 2) return
      const stage = stageRef.current
      const n = (indexRef.current + d + members.length) % members.length
      dirRef.current = d
      setPhase("leaving")
      const done = () => {
        setPhase("entering")
        onChange(n)
      }
      if (!stage) return done()
      const anim = stage.animate(
        [
          { transform: "none", opacity: 1 },
          { transform: `translateX(${-d * 40}px) rotate(${-d * 3}deg)`, opacity: 0 },
        ],
        { duration: dur(280), easing: "ease-in", fill: "forwards" }
      )
      anim.onfinish = done
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [members.length, onChange, reduced]
  )

  const close = useCallback(() => {
    if (phaseRef.current !== "ready") return
    setPhase("closing")
    timer.current = window.setTimeout(() => {
      const stage = stageRef.current
      const src = srcRef.current
      setPhase("returning")
      const finish = () => {
        stage?.getAnimations().forEach((a) => a.cancel())
        setPhase("closed")
        onClosed()
        src?.focus({ preventScroll: true })
      }
      if (!stage || !src) return finish()
      const to = toSource(src)
      const anim = stage.animate(
        [
          { transformOrigin: "0 0", transform: "none" },
          { transformOrigin: "0 0", transform: to },
        ],
        { duration: dur(560), easing: EASE, fill: "forwards" }
      )
      anim.onfinish = finish
    }, dur(260))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClosed, toSource, reduced])

  /* 3D ulice za oknem: kamera popojede s každým členem (drift −0.4…0.4). */
  const driftT = useMotionValue(0)
  const drift = useSpring(driftT, { stiffness: 50, damping: 18 })
  useEffect(() => {
    if (index < 0) return
    const n = Math.max(1, members.length - 1)
    driftT.set((index / n - 0.5) * 0.8)
  }, [index, members.length, driftT])

  /* Kolečko / trackpad: jedno gesto = jeden člen dopředu nebo zpět.
     Doběh setrvačnosti trackpadu (další události v rychlém sledu) drží zámek,
     takže se nepřeskočí víc lidí naráz. Jen na stole — na telefonu se okno
     posouvá normálně. */
  useEffect(() => {
    const root = rootRef.current
    if (!open || !root) return
    const desk = window.matchMedia("(min-width: 900px) and (orientation: landscape) and (min-height: 521px)")
    let acc = 0
    let lockUntil = 0
    const onWheel = (e: WheelEvent) => {
      if (!desk.matches) return
      e.preventDefault()
      const now = performance.now()
      const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1
      const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit
      if (now < lockUntil) {
        lockUntil = Math.max(lockUntil, now + 160)
        return
      }
      acc += d
      if (Math.abs(acc) < 24) return
      const dir = acc > 0 ? 1 : -1
      acc = 0
      lockUntil = now + 650
      sfx.modal(() => sfx.whoosh(dir, 0.45, 0.14))
      go(dir)
    }
    root.addEventListener("wheel", onWheel, { passive: false })
    return () => root.removeEventListener("wheel", onWheel)
  }, [open, go])

  /* Klávesnice: Esc, šipky. */
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close()
      else if (e.key === "ArrowRight") go(1)
      else if (e.key === "ArrowLeft") go(-1)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, close, go])

  /* Fokus nezůstane mimo okno. */
  const trap = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab" || !rootRef.current) return
    const list = Array.from(rootRef.current.querySelectorAll<HTMLElement>(FOCUSABLE))
    if (!list.length) return
    const first = list[0]
    const last = list[list.length - 1]
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  /* Náklon za myší (na dotyku pomalé samovolné kývání). */
  useEffect(() => {
    if (!ready || reduced || !heavy) return
    const stage = stageRef.current
    const big = bignameRef.current
    if (!stage) return
    const tilt = { tx: 0, ty: 0, x: 0, y: 0 }
    const idle = window.matchMedia("(hover: none)").matches
    const onMove = (e: PointerEvent) => {
      tilt.tx = e.clientX / window.innerWidth - 0.5
      tilt.ty = e.clientY / window.innerHeight - 0.5
    }
    window.addEventListener("pointermove", onMove)
    let raf = 0
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop)
      if (document.hidden) return
      const gx = idle ? Math.sin(now / 1600) * 0.35 : tilt.tx
      const gy = idle ? Math.cos(now / 2100) * 0.25 : tilt.ty
      tilt.x += (gx - tilt.x) * 0.07
      tilt.y += (gy - tilt.y) * 0.07
      if (!stage.getAnimations().length) stage.style.transform = `rotateY(${tilt.x * 22}deg) rotateX(${-tilt.y * 16}deg)`
      if (big) big.style.transform = `translate(${-tilt.x * 40}px,calc(-50% + ${-tilt.y * 20}px))`
    }
    raf = requestAnimationFrame(loop)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener("pointermove", onMove)
      stage.style.transform = "none"
    }
  }, [ready, reduced, heavy])

  if (!host) return null

  const spread = ready ? 1 : 0
  const layer = (z: number): CSSProperties => ({ transform: `translateZ(${z * spread}px)` })
  const ed = (field?: string) => (block && field ? editable(block, field) : {})
  const itemPath = (field: "label" | "value" | "note") => (t && t.item !== null ? `items.${t.item}.${field}` : undefined)

  const cut = t?.cut ? IMAGE_SIZE[t.cut] : undefined
  const box = t ? cutBox(t.ar) : null
  const dood = t?.dood ? DOOD[t.dood] : null
  const line = t ? `${t.name} `.repeat(6) : ""
  const total = pad(members.length)

  return createPortal(
    <div
      ref={rootRef}
      className={[m.modal, open && m.open, ready && m.ready, phase === "returning" && m.fading].filter(Boolean).join(" ")}
      role="dialog"
      aria-modal="true"
      aria-labelledby="tym-modal-name"
      aria-hidden={!open}
      inert={!open}
      data-lenis-prevent
      style={{ "--subt": SUBT } as Vars}
      onKeyDown={trap}
    >
      <div className={m.bg} onClick={close} />
      {open ? (
        <StreetScene className={m.scene} words={SCENE_WORDS.domov} opacity={{ light: 0.32, dark: 0.3 }} life={0.5} drift={drift} />
      ) : null}
      <div className={m.bigname} ref={bignameRef} aria-hidden="true">
        {t
          ? [
              [".1s", "4%", "7s"],
              [".22s", "7%", "5.2s"],
              [".34s", "2.5%", "9s"],
            ].map(([dl, dx, sp]) => (
              <div key={`${t.id}${dl}`} style={{ "--dl": dl } as Vars}>
                <span style={{ "--dx": dx, "--sp": sp } as Vars}>{line}</span>
              </div>
            ))
          : null}
      </div>
      <button ref={closeRef} type="button" className={m.close} aria-label="Zavřít" onClick={close} />

      <div className={m.mwrap}>
        <div className={m.stagewrap}>
          <div
            ref={stageRef}
            className={`${m.stage} ${t && !t.cut ? m.noCut : ""}`}
            style={
              t
                ? ({
                    // Natržení začíná těsným tvarem fotky a po otevření se rozevře.
                    "--ft":
                      phase === "closed" || phase === "opening"
                        ? torn(index + 5, 1.6, 16)
                        : torn(index + 70, 2.2, 16),
                    "--fi": torn(index + 90, 1.4, 16),
                  } as Vars)
                : undefined
            }
          >
            {t ? (
              <>
                <div className={m.ly} style={layer(Z.frame)}>
                  <div className={m.frame} />
                </div>
                <div className={m.ly} style={layer(Z.bg)}>
                  <div className={m.lbg}>
                    <Image src={t.img} alt="" fill sizes="(min-width: 600px) 560px, 80vw" style={{ objectPosition: t.op }} />
                  </div>
                </div>
                <div className={`${m.ly} ${m.lname}`} style={layer(Z.name)}>
                  <span className={t.name.length > 5 ? m.long : undefined}>{t.name}</span>
                </div>
                {t.cut && cut && box ? (
                  <>
                    <div className={`${m.ly} ${m.lshd}`} style={{ ...layer(Z.shd), "--cx": box.cx, "--cy": box.cy, "--cw": box.cw } as Vars}>
                      <Image src={t.cut} alt="" width={cut.w} height={cut.h} sizes="(min-width: 600px) 580px, 88vw" />
                    </div>
                    <div className={`${m.ly} ${m.lcut}`} style={{ ...layer(Z.cut), "--cx": box.cx, "--cy": box.cy, "--cw": box.cw } as Vars}>
                      <Image src={t.cut} alt="" width={cut.w} height={cut.h} sizes="(min-width: 600px) 580px, 88vw" />
                    </div>
                  </>
                ) : null}
                <div className={`${m.ly} ${m.ldood}`} style={layer(Z.dood)}>
                  {dood ? (
                    <svg style={dood.style} viewBox={dood.viewBox} aria-hidden="true">
                      <path pathLength={1} d={dood.d} />
                    </svg>
                  ) : null}
                </div>
                <div className={`${m.ly} ${m.ltape}`} style={layer(Z.tape)}>
                  <span className={m.tape} />
                  <span className={`${m.tape} ${m.tapeB}`} />
                </div>
                {t.face ? (
                  <div className={`${m.ly} ${m.lface}`} style={layer(Z.face)}>
                    <div className={m.idp} style={{ "--ic": torn(index + 120, 2.5, 7) } as Vars}>
                      <Image src={t.face} alt={t.full || t.name} width={360} height={360} sizes="160px" />
                      <span className={m.tape} />
                    </div>
                  </div>
                ) : null}
                <div className={`${m.ly} ${m.ltag}`} style={layer(Z.tag)}>
                  <div className={m.note} style={{ "--ntorn": torn(index + 40, 4, 5) } as Vars}>
                    <b>{t.name}</b>
                    <s>
                      {pad(index + 1)} / {total}
                    </s>
                  </div>
                </div>
                <div className={m.flash} data-flash />
              </>
            ) : null}
          </div>
        </div>

        <div className={m.info}>
          {t ? (
            <>
              <small>
                {side} · {pad(index + 1)}
              </small>
              <h3 id="tym-modal-name">
                <span {...ed(itemPath("label"))}>{t.name}</span>
                <span className={m.dot} aria-hidden="true" />
              </h3>
              {t.full ? <div className={m.full}>{t.full}</div> : null}
              {t.role ? (
                <div className={m.role} {...ed(itemPath("value"))}>
                  {t.role}
                </div>
              ) : null}
              {t.facts.length ? (
                <dl className={m.facts}>
                  {t.facts.map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>{v}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {t.stats.length ? (
                <div className={m.bars}>
                  {t.stats.map(([k, v], bi) => (
                    <div key={k} className={m.bar}>
                      <span>{k}</span>
                      <i role="img" aria-label={`${k}: ${v} z 10`}>
                        {Array.from({ length: 10 }, (_, j) => (
                          <b key={j} className={j < v ? m.lit : undefined} style={{ "--bd": `${380 + bi * 90 + j * 45}ms` } as Vars} />
                        ))}
                      </i>
                      <em aria-hidden="true">{v}</em>
                    </div>
                  ))}
                </div>
              ) : null}
              {t.bio ? (
                <p className={m.bio} {...ed(itemPath("note"))}>
                  {t.bio}
                </p>
              ) : null}
              {t.soc.length ? (
                <div className={m.soc}>
                  {t.soc.map(([n, u]) => (
                    <a key={u} href={u} target="_blank" rel="noopener noreferrer">
                      {n} ↗
                    </a>
                  ))}
                </div>
              ) : null}
              {members.length > 1 ? (
                <div className={m.mnav}>
                  <button type="button" onClick={() => go(-1)}>
                    ← Předchozí
                  </button>
                  <button type="button" onClick={() => go(1)}>
                    Další →
                  </button>
                  <span className={m.pos}>
                    {pad(index + 1)} / {total}
                  </span>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </div>,
    host
  )
}
