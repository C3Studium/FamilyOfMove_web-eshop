"use client"

import { useSpring } from "framer-motion"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { sfx } from "@/motion/sound/engine"
import { FALLBACK_TEAM, nameKey } from "@modules/home/Team/data"
import StreetScene, { WORDS } from "@modules/street-scene"
import { useFocusTrap } from "@modules/layout/FomChrome/hooks"

import { ABOUT, GLYPHS } from "./copy"
import { createRing, type RingHandle } from "./engine"
import MemberCard from "./MemberCard"
import MemberDetail from "./MemberDetail"
import { takeAboutStart } from "./start"
import a from "./about.module.scss"
import { fxMode } from "@/fx/core"

const pad = (n: number) => String(n).padStart(2, "0")
const TEAM = FALLBACK_TEAM

type Vars = CSSProperties & Record<`--${string}`, string | number>
type TeamMember = (typeof TEAM)[number]

/**
 * Scéna za prstencem podle člověka: jiné rozestavění ulice (seed), jeho
 * slova (jméno, role, fakt místo obecných) a jiný směr pohybu kamery —
 * do stran i šikmo. Stejný směr má i tichý text v pozadí (`.lore`).
 */
const DIRS: [number, number][] = [
  [-0.34, 0.14],
  [0.3, -0.2],
  [-0.22, -0.26],
  [0.38, 0.18],
  [0.12, 0.3],
]
const up = (v: string | undefined, fallback: string) => (v || fallback).toUpperCase()
const sceneOf = (m: TeamMember, i: number) => {
  const swap: Record<string, string> = {
    TRÉNINK: up(m.name, "PARTA"),
    MERCH: up(m.role, "PARTA"),
    "DROP 01": up(m.facts[0]?.[1], "OD 2012"),
    SKOK: up(m.facts[2]?.[1], "SKOK"),
  }
  return {
    words: WORDS.map((w) => ({ ...w, s: swap[w.s] ?? w.s })),
    seed: 7713 + i * 131,
    dir: DIRS[i % DIRS.length],
  }
}
const SCENES = TEAM.map(sceneOf)
/** Jak dlouho musí výběr stát, než se scéna vymění (rychlé listování ji nepřekresluje). */
const SETTLE_MS = 420
/** Scéna v pozadí se postaví až po nástupu okna (podklad .backdrop doběhne za ~0,7 s). */
const SCENE_DELAY_MS = 480

type Mode = "ring" | "flat"

/**
 * „O nás" — okno přes celou obrazovku s týmem. Na počítači a tabletu karty
 * členů stojí na prstenci ve 3D (engine.ts, pohyb z DepthRibbon); klik na
 * hlavní kartu otevře údaje člena, řada ustoupí doleva. Telefon (úzké nebo
 * nízké okno), prohlížeč bez CSS 3D a ruční `?fx=static` dostanou plochou
 * vodorovnou řadu stejných karet — výkon prstenec nevypíná. Na telefonu
 * naležato řada s detailem zůstává vidět: celá odjede doleva (jen transform,
 * about.module.scss), hlavní karta stojí vlevo a údaje vyjedou vpravo.
 *
 * Smyčka enginu běží jen při otevřeném okně (a jen když se něco hýbe);
 * zavřením se komponenta odpojí a engine uklidí posluchače i časovače.
 */
export default function AboutOverlay({
  active,
  on,
  onClose,
}: {
  /** Okno je otevřené (ne dojezd zavírání). */
  active: boolean
  /** Třída pro nástup/odchod (usePresence). */
  on: boolean
  onClose: () => void
}) {
  const reduced = useSiteReducedMotion()
  const rootRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<HTMLDivElement>(null)
  const flatRef = useRef<HTMLDivElement>(null)
  const ringRef = useRef<RingHandle | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const [mode, setMode] = useState<Mode | null>(null)
  const [current, setCurrent] = useState(0)
  const [detail, setDetail] = useState(false)
  const detailRef = useRef(false)
  detailRef.current = detail

  useFocusTrap(rootRef, active)

  /* Scéna + text v pozadí podle člověka: vymění se až po zastavení, stará
     se rozplyne (dvě plátna jen na chvíli prolnutí). */
  const [scenes, setScenes] = useState<{ i: number; k: number }[]>([])
  const driftX = useSpring(0, { stiffness: 18, damping: 14 })
  const driftY = useSpring(0, { stiffness: 18, damping: 14 })
  useEffect(() => {
    const t = window.setTimeout(() => {
      setScenes((list) => (list.at(-1)?.i === current ? list : [...list.slice(-1), { i: current, k: performance.now() }]))
      const [dx, dy] = SCENES[current]?.dir ?? [0, 0]
      driftX.set(dx)
      driftY.set(dy)
    }, SETTLE_MS)
    return () => window.clearTimeout(t)
  }, [current, driftX, driftY])
  useEffect(() => {
    if (scenes.length < 2) return
    const t = window.setTimeout(() => setScenes((list) => list.slice(-1)), 1000)
    return () => window.clearTimeout(t)
  }, [scenes])

  /* Scéna se postaví až po nástupu okna: stavba ulice a první snímek (~40 ms)
     by jinak padly do stejných snímků jako připojení okna — nástup by cukl.
     Podklad je do té doby prázdný, scéna se pak prolne (`.sceneSet`). */
  const [sceneOn, setSceneOn] = useState(false)
  useEffect(() => {
    const t = window.setTimeout(() => setSceneOn(true), SCENE_DELAY_MS)
    return () => window.clearTimeout(t)
  }, [])

  /* Režim podle zařízení — hned po připojení, před prvním vykreslením scény. */
  useLayoutEffect(() => {
    /* 3D prstenec je nosná část webu a je optimalizovaný (klient 12., 13. a
       16. 12. 2026): běží i na telefonu (naležato i na výšku) — engine scénu
       zmenší podle okna jako DepthRibbon v portfoliu. Plochá řada jen při
       omezeném pohybu, ručním `static` a v prohlížeči bez CSS 3D. */
    const flat =
      reduced ||
      fxMode() === "static" ||
      (typeof CSS !== "undefined" && !CSS.supports("transform-style", "preserve-3d"))
    setMode(flat ? "flat" : "ring")
  }, [reduced])

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true })
  }, [])

  /* Engine prstence — jen v režimu `ring`, uklidí se při zavření. */
  useEffect(() => {
    if (mode !== "ring" || !sceneRef.current) return
    const ring = createRing(sceneRef.current, GLYPHS, {
      onIndex: setCurrent,
      onPick: () => setDetail(true),
    })
    ringRef.current = ring
    // otevřeno z nástěnky týmu: dotočit na kliknutého člověka
    const st = takeAboutStart()
    if (st) {
      const i = TEAM.findIndex((m) => m.id === st.id || nameKey(m.name) === nameKey(st.name))
      if (i > 0) window.setTimeout(() => ring.goTo(i), 380)
    }
    return () => {
      ring.destroy()
      ringRef.current = null
    }
  }, [mode])

  useEffect(() => {
    ringRef.current?.setDetail(detail)
  }, [detail, mode])

  /* Plochá řada: otevřeno z nástěnky týmu → rovnou na člověka. */
  useEffect(() => {
    if (mode !== "flat") return
    const st = takeAboutStart()
    if (!st) return
    const i = TEAM.findIndex((m) => m.id === st.id || nameKey(m.name) === nameKey(st.name))
    const row = flatRef.current
    const card = row?.querySelectorAll<HTMLElement>("[data-card]")[i]
    if (row && card) row.scrollLeft = card.offsetLeft - (row.clientWidth - card.offsetWidth) / 2
  }, [mode])

  /* Zvuky: dokud je okno otevřené, stránka pod ním mlčí — hraje jen prstenec
     (motion/sound/engine `muteSite`); zavřením se zvuky stránky vrátí. */
  useEffect(() => (active ? sfx.muteSite() : undefined), [active])

  /* Stránka pod oknem „odjede" (html[data-about-open], about.module.scss) —
     zůstane prázdný podklad s 3D ulicí a na něm prstenec. */
  useEffect(() => {
    const root = document.documentElement
    if (active) root.dataset.aboutOpen = ""
    else delete root.dataset.aboutOpen
    return () => {
      delete root.dataset.aboutOpen
    }
  }, [active])

  /* Plochá řada: aktivní karta podle posunu. */
  useEffect(() => {
    const row = flatRef.current
    if (mode !== "flat" || !row) return
    let frame = 0
    const onScroll = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const cards = Array.from(row.querySelectorAll<HTMLElement>("[data-card]"))
        const mid = row.scrollLeft + row.clientWidth / 2
        let best = 0
        let bestD = Infinity
        cards.forEach((card, i) => {
          const d = Math.abs(card.offsetLeft + card.offsetWidth / 2 - mid)
          if (d < bestD) {
            bestD = d
            best = i
          }
        })
        setCurrent(best)
      })
    }
    row.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      row.removeEventListener("scroll", onScroll)
    }
  }, [mode])

  const flatTo = useCallback((index: number) => {
    const row = flatRef.current
    const card = row?.querySelectorAll<HTMLElement>("[data-card]")[index]
    if (!row || !card) return
    row.scrollTo({ left: card.offsetLeft - (row.clientWidth - card.offsetWidth) / 2, behavior: "smooth" })
    setCurrent(index)
  }, [])

  const step = useCallback(
    (direction: number) => {
      if (mode === "ring") ringRef.current?.step(direction)
      else {
        const next = (current + direction + TEAM.length) % TEAM.length
        flatTo(next)
      }
    },
    [mode, current, flatTo]
  )

  const press = useCallback(
    (index: number) => {
      if (mode === "ring") ringRef.current?.press(index)
      else {
        flatTo(index)
        setDetail(true)
      }
    },
    [mode, flatTo]
  )

  /* Klávesy: Escape zavře nejdřív detail (zachytávací fáze, než ho chytí
     chrome — ten pak `defaultPrevented` nechá být), šipky listují. */
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && detailRef.current) {
        event.preventDefault()
        setDetail(false)
        return
      }
      const tag = (event.target as HTMLElement | null)?.tagName ?? ""
      if (/INPUT|TEXTAREA|SELECT/.test(tag)) return
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault()
        step(event.key === "ArrowRight" ? 1 : -1)
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [active, step])

  /* Fokus: do detailu na „Zpět", po zavření na kartu člena. */
  const firstDetail = useRef(true)
  useEffect(() => {
    if (firstDetail.current) {
      firstDetail.current = false
      return
    }
    const root = rootRef.current
    if (!root) return
    const timer = window.setTimeout(() => {
      if (detail) root.querySelector<HTMLElement>(`.${a.back}`)?.focus({ preventScroll: true })
      else
        root
          .querySelectorAll<HTMLElement>(`[data-card] .${a.hit}`)
          [current]?.focus({ preventScroll: true })
    }, 80)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail])

  const member = TEAM[current] ?? TEAM[0]

  const cards = TEAM.map((m, i) => (
    <MemberCard
      key={m.id}
      member={m}
      index={i}
      total={TEAM.length}
      current={i === current}
      onPress={press}
      onFocusCard={(index) => (mode === "ring" ? ringRef.current?.goTo(index) : flatTo(index))}
    />
  ))

  return (
    <div
      ref={rootRef}
      id="fom-about"
      className={a.layer}
      data-on={on || undefined}
      data-mode={mode ?? undefined}
      data-detail={detail || undefined}
      role="dialog"
      aria-modal="true"
      aria-label={ABOUT.nadpis}
      data-lenis-prevent
    >
      <div className={a.backdrop} aria-hidden="true" />
      {/* Jedna scéna pro celé okno: člověk = jiná slova a ulice v témže plátně
          (engine je prolne); pozadí stránky pod oknem se mezitím zastaví (role modal). */}
      {/* `data-tone="dark"`: scéna kreslí světlé čáry tmavými tokeny sama — dřív
          ji obracel filtr přes celé okno, počítaný v každém snímku scény. */}
      {sceneOn ? (
      <div className={a.sceneSet} data-tone="dark">
        <StreetScene
          className={a.street}
          role="modal"
          words={SCENES[scenes.at(-1)?.i ?? current].words}
          seed={SCENES[scenes.at(-1)?.i ?? current].seed}
          opacity={{ light: 0.34, dark: 0.3 }}
          life={0.5}
          drift={driftX}
          driftY={driftY}
        />
      </div>
      ) : null}
      {scenes.map(({ i, k }, si) => {
        const sc = SCENES[i]
        const m = TEAM[i]
        const out = si < scenes.length - 1
        const lore = [m.full || m.name, m.role, ...m.facts.map(([, v]) => v)].filter(Boolean)
        return (
          <div key={k} className={a.sceneSet} data-out={out || undefined}>
            <div
              className={a.lore}
              aria-hidden="true"
              style={{ "--dx": `${sc.dir[0] * 220}px`, "--dy": `${sc.dir[1] * 160}px` } as Vars}
            >
              <b>{m.name}</b>
              {lore.map((t, li) => (
                <span key={li} style={{ "--k": 0.5 + li * 0.35, "--li": li } as Vars}>
                  {t}
                </span>
              ))}
            </div>
          </div>
        )
      })}
      <div className={a.grain} aria-hidden="true" />
      <div className={a.ghost} aria-hidden="true">
        Family of move
      </div>

      <header className={a.top}>
        <div className={a.titles}>
          <small>{ABOUT.stitek}</small>
          <h2>{ABOUT.nadpis}</h2>
          <span className={a.brush}>{ABOUT.poznamka}</span>
        </div>
        <button ref={closeRef} type="button" className={a.x} aria-label={ABOUT.zavrit} onClick={onClose}>
          ✕
        </button>
      </header>

      {mode === "ring" ? (
        <div ref={sceneRef} className={a.scene}>
          {/* Oblouky nad a pod řadou — engine je kreslí z promítnutých hran karet. */}
          <svg className={a.arcs} aria-hidden="true">
            {(["top", "bot"] as const).map((k) => (
              <g key={k}>
                <path className={a.arcLine} data-arc={`${k}-line`} />
                <path className={a.arcTick} data-arc={`${k}-tick`} />
                <path className={a.arcMajor} data-arc={`${k}-major`} />
              </g>
            ))}
          </svg>
          <div className={a.thread} aria-hidden="true" />
          {Array.from({ length: 5 }, (_, i) => (
            <span key={i} className={a.glyph} data-glyph aria-hidden="true" />
          ))}
          <div className={a.world} data-world>
            {cards}
          </div>
        </div>
      ) : mode === "flat" ? (
        <div ref={flatRef} className={a.flat}>
          {cards}
        </div>
      ) : null}

      <footer className={a.bottom}>
        <span className={a.count}>
          {pad(current + 1)} <i>/ {pad(TEAM.length)}</i>
        </span>
        <span className={a.now} aria-live="polite">
          <b>{member.name}</b> {member.role}
        </span>
        <span className={a.hint}>{mode === "flat" ? ABOUT["napoveda.dotyk"] : ABOUT.napoveda}</span>
        <div className={a.pager}>
          <button type="button" aria-label="Předchozí člen" onClick={() => step(-1)}>
            ←
          </button>
          <button type="button" aria-label="Další člen" onClick={() => step(1)}>
            →
          </button>
        </div>
      </footer>

      <MemberDetail
        member={member}
        index={current}
        total={TEAM.length}
        open={detail}
        onClose={() => setDetail(false)}
        onStep={step}
      />
    </div>
  )
}
