"use client"

import { editable } from "@c3studium/valecms/edit"
import type {
  CSSProperties,
  FocusEvent,
  KeyboardEvent,
  MouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock, CopyButton } from "@lib/util/site-copy"
import { fillPlaceholders, itemFieldPath, itemText } from "@lib/util/site-copy"
import { useGate } from "@/motion/LoadProvider"
import { useHeavyFx } from "@/providers/PerformanceProvider"
import { follow, tick as clock } from "@/motion/ticker"

import { useChapter, useChapterOff } from "../Scroll/context"

import ActivityCard, { SmartLink } from "./ActivityCard"
import { EDGE, NOTE_EDGE, moznosti, resolveActivities } from "./data"
import { markFocus, mayIdle } from "@/motion/glitch"
import { sfx } from "@/motion/sound/engine"

import { drawFx, microGlitch, photoGlitch, runFlyBall } from "./effects"
import { useCardFlight } from "./useCardFlight"
import s from "./style.module.scss"

type Props = {
  /** `index.aktivity` — nadpis, popisky. */
  block?: CopyBlock
  /** `index.aktivity-karty` — karty. */
  cards?: CopyBlock
  /** `tlacitko.index.aktivity` — „Všechny aktivity →". */
  button?: CopyButton
  buttonLabel: string
  buttonHref: string
}

const ROUGH_ID = "fom-aktivity-rough"
const WORDS = ["flow", "kong", "precision", "no limits", "pohyb spojuje", "crew", "fom"]
const SIDE_WORD = "Aktivity"
/** Výška oblouku skoku na trase (px) — stejná jako `.hop` ve stylech. */
const HOP_PX = 16

/** Stav pohybu řady — mimo React, mění se každý snímek. */
type Motion = {
  tx: number
  target: number
  nudge: number
  nudgeB: number
  ballX: number
  maxX: number
  starts: number[]
  cur: number
  dragging: boolean
  moved: boolean
  dx0: number
  tx0: number
  pid: number
  grid: { cw: number; gut: number }
  lockUntil: number
}

const ed = (doc: unknown, path: string | undefined, kind?: "text" | "image") =>
  doc && path ? (editable(doc, path, kind) as Record<string, string>) : {}

export default function Activities({ block, cards, button, buttonLabel, buttonHref }: Props) {
  useEditRerender()

  const reduced = useSiteReducedMotion()
  const { on: heavy } = useHeavyFx("activities-fx+ball", { kind: "2d", weight: "heavy" })
  const { go, ground } = useGate()
  const fxOn = heavy && !reduced
  /* Kapitola úvodní stránky: na desktopu posouvá řadu svislý scroll (sticky). */
  const chapter = useChapter()
  const chapterOff = useChapterOff()
  const chapterRef = useRef(chapter)
  chapterRef.current = chapter

  /* ---------------------------------------------------------------- texty -- */
  const items = useMemo(() => resolveActivities(cards), [cards])
  const n = items.length

  const title = block?.title?.trim() || "Čemu se věnujeme"
  const accent = block?.accent?.[0]?.trim() || title.split(/\s+/).pop() || ""
  const at = accent ? title.toLowerCase().lastIndexOf(accent.toLowerCase()) : -1

  const kickerRaw = itemText(block, "kicker", "")
  const kicker = kickerRaw
    ? fillPlaceholders(kickerRaw, { pocet: String(n), moznosti: moznosti(n) })
    : `Aktivity · ${moznosti(n)}`
  const kickerAttrs = /\{[a-z-]+\}/i.test(kickerRaw) ? {} : ed(block, itemFieldPath(block, "kicker"))

  const sub = itemText(block, "sub", "Vyber podle toho, co chceš. Každý týden s námi trénuje přes 120 dětí.")
  const subMark = itemText(block, "sub", "přes 120 dětí", "note")
  const markAt = subMark ? sub.indexOf(subMark) : -1

  const startText = itemText(block, "start", "nový? začni tady ↓")
  const startAttrs = ed(block, itemFieldPath(block, "start"))

  /* ----------------------------------------------------------------- refy -- */
  const pinRef = useRef<HTMLDivElement>(null)
  const sideRef = useRef<HTMLDivElement>(null)
  const sideVRef = useRef<HTMLSpanElement>(null)
  const vgRef = useRef<HTMLSpanElement>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const arcsRef = useRef<SVGSVGElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLUListElement>(null)
  const routeRef = useRef<HTMLDivElement>(null)
  const rballRef = useRef<HTMLSpanElement>(null)
  const faintRef = useRef<HTMLDivElement>(null)
  const fxRef = useRef<HTMLCanvasElement>(null)
  const flyRef = useRef<HTMLDivElement>(null)
  const bballRef = useRef<HTMLSpanElement>(null)
  const ovlRef = useRef<SVGSVGElement>(null)

  /** Probudí hlavní smyčku (spí, když řada i míček stojí). */
  const wakeRef = useRef<() => void>(() => {})
  const kick = () => wakeRef.current()
  const M = useRef<Motion>({
    tx: 0,
    target: 0,
    nudge: 0,
    nudgeB: 0,
    ballX: 0,
    maxX: 0,
    starts: [],
    cur: 0,
    dragging: false,
    moved: false,
    dx0: 0,
    tx0: 0,
    pid: 0,
    grid: { cw: 100, gut: 40 },
    lockUntil: 0,
  })
  const stageRef = useRef(false)
  const inViewRef = useRef(false)
  const hoveringRef = useRef<number | null>(null)
  const glitchStops = useRef(new Map<number, () => void>())
  const timers = useRef(new Set<number>())
  const fxOnRef = useRef(fxOn)
  fxOnRef.current = fxOn
  const nRef = useRef(n)
  nRef.current = n

  const [cur, setCur] = useState(0)
  const [stage, setStage] = useState(false)
  const [inView, setInView] = useState(false)
  const [seen, setSeen] = useState(false)
  const shown = (go && seen) || reduced

  const later = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current.delete(id)
      fn()
    }, ms)
    timers.current.add(id)
  }, [])
  useEffect(() => {
    const set = timers.current
    const stops = glitchStops.current
    return () => {
      set.forEach((id) => clearTimeout(id))
      set.clear()
      stops.forEach((stop) => stop())
      stops.clear()
    }
  }, [])

  /* -------------------------------------------------------------- pohyb -- */
  const cardEls = () => Array.from(trackRef.current?.querySelectorAll<HTMLElement>("[data-card]") || [])

  /** Začátky karet v řadě. Měří se znovu, když jsou stará čísla nepoužitelná —
   *  sekce mimo obraz (před příjezdem) má karty bez rozvržení a všechny
   *  začátky vyšly 0: řada pak „stála" na první kartě a míček na trase taky. */
  const freshStarts = () => {
    const m = M.current
    const cs = cardEls()
    if (cs.length > 1 && (m.starts.length !== cs.length || !m.starts[m.starts.length - 1])) {
      const starts = cs.map((c) => c.offsetLeft)
      if (starts[starts.length - 1] > 0) m.starts = starts
    }
    return m.starts
  }

  const nearest = (x: number) => {
    const m = M.current
    freshStarts()
    let best = 0
    let dist = 1e9
    m.starts.forEach((start, i) => {
      const v = Math.min(start, m.maxX)
      if (Math.abs(-v - x) < dist) {
        dist = Math.abs(-v - x)
        best = i
      }
    })
    return best
  }

  const setActive = (i: number) => {
    M.current.cur = i
    setCur(i)
    kick()
  }

  const goTo = useCallback(
    (i: number, user: boolean) => {
      const m = M.current
      const c = Math.max(0, Math.min(nRef.current - 1, i))
      setActive(c)
      if (!stageRef.current) {
        const track = trackRef.current
        const card = cardEls()[c]
        if (track && card && user) {
          m.lockUntil = performance.now() + 700
          const inset = parseFloat(getComputedStyle(track).scrollPaddingInlineStart) || 18
          track.scrollTo({ left: card.offsetLeft - inset, behavior: reduced ? "auto" : "smooth" })
        }
        return
      }
      m.target = -Math.min(freshStarts()[c] || 0, m.maxX)
      kick()
      const ch = chapterRef.current
      if (user && ch?.trackOn && m.maxX > 0) ch.seekTrack(Math.min(m.starts[c] || 0, m.maxX) / m.maxX, reduced)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [reduced]
  )

  /** Rozměry plochy, karet a nápisu z prototypu (`fit`). */
  const fit = useCallback(() => {
    const pin = pinRef.current
    const side = sideRef.current
    const sideV = sideVRef.current
    const head = headRef.current
    const track = trackRef.current
    if (!pin || !side || !sideV || !head || !track) return

    const isStage = getComputedStyle(pin).getPropertyValue("--stage").trim() === "1"
    if (isStage !== stageRef.current) {
      stageRef.current = isStage
      setStage(isStage)
      M.current.tx = M.current.target = 0
      track.style.transform = ""
      if (faintRef.current) faintRef.current.style.transform = ""
    }

    const H = pin.clientHeight
    const W = pin.clientWidth
    if (isStage) {
      side.style.setProperty("--vfs", "100px")
      const k = H / (sideV.getBoundingClientRect().height || 1)
      // na výšku (velký tablet) by slovo podle výšky sebralo kartám čtvrtinu šířky
      const vfs = 100 * k * 0.96
      const portrait = window.matchMedia("(orientation: portrait)").matches
      side.style.setProperty("--vfs", `${(portrait ? Math.min(vfs, W * 0.13) : vfs).toFixed(1)}px`)
      const sideW = side.getBoundingClientRect().width + W * 0.015
      const padL = Math.max(20, W * 0.035)
      pin.style.setProperty("--sideW", `${sideW}px`)
      pin.style.setProperty("--padL", `${padL}px`)
      const top = head.offsetTop + head.offsetHeight + H * 0.035
      const bottom = Math.max(78, H * 0.145)
      const ch = Math.max(260, H - top - bottom)
      const avail = W - sideW - padL - W * 0.02
      const gap = Math.max(26, W * 0.028)
      // ~3⅓ karty v záběru → další vykukuje a zve k posunu
      const cw = Math.min((avail - gap * 2) / 2.75, ch * 0.88)
      pin.style.setProperty("--ch", `${ch}px`)
      pin.style.setProperty("--cw", `${cw}px`)
      pin.style.setProperty("--gap", `${gap}px`)
      pin.style.setProperty("--trackTop", `${top}px`)
      M.current.grid = { cw: Math.max(60, (W - 2 * padL) / 12), gut: padL }
    } else {
      side.style.removeProperty("--vfs")
      ;["--sideW", "--padL", "--ch", "--cw", "--gap", "--trackTop"].forEach((v) => pin.style.removeProperty(v))
      M.current.grid = { cw: Math.max(60, (W - 36) / 12), gut: 18 }
    }

    requestAnimationFrame(() => {
      const m = M.current
      const cs = cardEls()
      m.starts = cs.map((c) => c.offsetLeft)
      if (stageRef.current) {
        const sideW = parseFloat(pin.style.getPropertyValue("--sideW")) || 0
        const padL = parseFloat(pin.style.getPropertyValue("--padL")) || 0
        const view = W - sideW - padL
        m.maxX = Math.max(0, track.scrollWidth - view + W * 0.01)
      }
      chapterRef.current?.setTrack(stageRef.current ? m.maxX : 0)
      // svislý název karty se vejde do pruhu
      cs.forEach((card, i) => {
        const strip = card.querySelector<HTMLElement>(`.${CSS.escape(s.strip)}`)
        const h = strip?.querySelector<HTMLElement>("h3")
        const no = strip?.querySelector<HTMLElement>(`.${CSS.escape(s.no)}`)
        if (!strip || !h || !no) return
        const maxW = strip.clientWidth * 0.62
        const maxL = strip.clientHeight * (i === 0 ? 0.56 : 0.62) - no.offsetHeight - 12
        h.style.setProperty("--tfs", "100px")
        const r = h.getBoundingClientRect()
        if (!r.width || !r.height) return
        const f = Math.min((100 * maxW) / r.width, (100 * maxL) / r.height)
        h.style.setProperty("--tfs", `${Math.max(12, f).toFixed(1)}px`)
      })
      goTo(m.cur, false)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goTo])

  useEffect(() => {
    const pin = pinRef.current
    if (!pin) return
    fit()
    const ro = new ResizeObserver(() => fit())
    ro.observe(pin)
    if (trackRef.current) ro.observe(trackRef.current)
    let cancelled = false
    document.fonts?.ready.then(() => !cancelled && fit())
    return () => {
      cancelled = true
      ro.disconnect()
    }
  }, [fit, n])

  /* ------------------------------------------------------- viditelnost -- */
  useEffect(() => {
    const pin = pinRef.current
    if (!pin) return
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[0]
        inViewRef.current = e.isIntersecting
        setInView(e.isIntersecting)
        const half = (e.rootBounds?.height || window.innerHeight) * 0.5
        if (e.intersectionRatio >= 0.35 || (e.isIntersecting && e.intersectionRect.height >= half)) setSeen(true)
      },
      { threshold: [0, 0.05, 0.2, 0.35, 0.5] }
    )
    io.observe(pin)
    return () => io.disconnect()
  }, [])

  const [docHidden, setDocHidden] = useState(false)
  useEffect(() => {
    const onVis = () => setDocHidden(document.hidden)
    onVis()
    document.addEventListener("visibilitychange", onVis)
    return () => document.removeEventListener("visibilitychange", onVis)
  }, [])
  const running = inView && !docHidden && !chapterOff

  /* Příjezd (Scroll/Chapter.tsx, `enter="rise"`): karty doskáčou po obloucích. */
  useCardFlight({ panIn: chapter?.panIn, on: stage && !reduced, pinRef, trackRef, arcsRef })

  /* Svislý scroll → posun řady (kapitola drží sekci přilepenou). */
  const trackOn = !!chapter?.trackOn && stage
  const trackMv = chapter?.track
  useEffect(() => {
    if (!trackOn || !trackMv) return
    const apply = (p: number) => {
      const m = M.current
      if (m.dragging) return
      m.target = -p * m.maxX
      kick()
      const i = nearest(m.target)
      if (i !== m.cur) setActive(i)
    }
    apply(trackMv.get())
    return trackMv.on("change", apply)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackOn, trackMv])
  useEffect(() => {
    if (!stage) chapterRef.current?.setTrack(0)
  }, [stage])

  /* ------------------------------------------------- hlavní smyčka -- */
  useEffect(() => {
    if (!running) return
    const track = trackRef.current
    const route = routeRef.current
    const rball = rballRef.current
    const pin = pinRef.current
    if (!track || !route || !rball || !pin) return
    const fxCv = fxRef.current
    // Na úvodní stránce je plátno skryté (průhledná sekce) — nekreslit naprázdno.
    const fxCtx = fxCv && getComputedStyle(fxCv).display !== "none" ? fxCv.getContext("2d") : null
    let still = false

    // Rozměry jen z ResizeObserveru: čtení clientWidth v každém snímku po zápisu
    // transformací nutilo prohlížeč k synchronnímu přepočtu rozvržení.
    const size = { W: route.clientWidth, pw: pin.clientWidth, ph: pin.clientHeight }
    const ro = new ResizeObserver(() => {
      size.W = route.clientWidth
      size.pw = pin.clientWidth
      size.ph = pin.clientHeight
    })
    ro.observe(route)
    ro.observe(pin)

    let lastSeg = 0
    const moveBall = (x: number, dt: number) => {
      const m = M.current
      const old = m.ballX
      // Míček stojí na místě → nic nepsat (žádné přepočty stylů naprázdno).
      if (Math.abs(x - old) < 0.05) {
        if (still) return
        still = true
      } else still = false
      m.ballX += (x - m.ballX) * Math.min(1, dt * 7)
      // Míček skáče po obloucích trasy (výška oblouku = .hop v CSS).
      const segW = size.W / Math.max(1, nRef.current - 1)
      const f = segW > 0 ? (((m.ballX % segW) + segW) % segW) / segW : 0
      const hop = stageRef.current ? HOP_PX * 4 * f * (1 - f) : Math.min(10, Math.abs(m.ballX - old) * 1.6)
      // ťuk při dopadu na zastávku trasy (míček k ní dojede blíž než 3 px)
      if (segW > 0 && stageRef.current) {
        const k = Math.round(m.ballX / segW)
        const near = Math.abs(m.ballX - k * segW)
        if (near < 3 && k !== lastSeg) {
          lastSeg = k
          sfx.hop(0.3, (m.ballX / Math.max(1, size.W)) * 2 - 1)
        } else if (near > segW * 0.3) lastSeg = -1
      }
      rball.style.transform = `translate(${m.ballX.toFixed(1)}px,${(-hop).toFixed(1)}px) rotate(${(m.ballX * 3).toFixed(0)}deg)`
      route.style.setProperty("--fx", `${m.ballX}px`)
    }

    /* Pruh „smooth" společných hodin (motion/ticker): 60 / 120 fps podle stroje.
       Spí, když řada i míček stojí; budí ho tah, šipky, scroll kapitoly a posun řady. */
    let bgX = 0
    const frame = (now: number, ms: number) => {
      const m = M.current
      const dt = Math.min(0.05, ms / 1000)
      const W = size.W
      const last = Math.max(1, nRef.current - 1)
      let moving = m.dragging

      if (!stageRef.current) {
        const mx = track.scrollWidth - track.clientWidth
        const p = mx > 0 ? track.scrollLeft / mx : 0
        const i = Math.round(p * last)
        if (i !== m.cur && now > m.lockUntil) setActive(i)
        moveBall(p * W, dt)
      } else {
        const d = m.target + m.nudge - m.tx
        if (Math.abs(d) > 0.05 || m.dragging) {
          moving = true
          m.tx += d * follow(m.dragging ? 0.5 : 0.12, ms)
          track.style.transform = `translate3d(${m.tx.toFixed(2)}px,0,0)`
          if (faintRef.current) faintRef.current.style.transform = `translate3d(${(m.tx * 0.08).toFixed(2)}px,0,0)`
        }
        bgX = m.tx * 0.25
        moveBall((m.cur / last) * W + (m.nudgeB * W) / last, dt)
      }
      return moving || !still
    }
    const loop = clock(frame, { lane: "smooth", el: pin })
    wakeRef.current = () => loop.wake()
    // telefon: řada se posouvá nativně → probudit při posunu
    const onTrackScroll = () => loop.wake()
    track.addEventListener("scroll", onTrackScroll, { passive: true })
    // Podklad (pomalé světlo) — pruh „film", 24 fps.
    const fxLoop =
      fxCv && fxCtx
        ? clock(
            (now) => {
              if (fxOnRef.current) drawFx(fxCv, fxCtx, size.pw, size.ph, M.current.grid, bgX, now / 1000)
            },
            { lane: "film", el: pin }
          )
        : null
    return () => {
      loop.stop()
      fxLoop?.stop()
      wakeRef.current = () => {}
      track.removeEventListener("scroll", onTrackScroll)
      ro.disconnect()
    }
    // fxOn: plátno se objeví / zmizí
  }, [running, fxOn, ground])

  /* ------------------------------------- jednorázové pošťouchnutí -- */
  useEffect(() => {
    if (!shown || reduced) return
    const run = () => {
      later(() => {
        if (hoveringRef.current !== null) return
        if (!stageRef.current) {
          cardEls().forEach((c) =>
            c.animate([{ translate: "0 0" }, { translate: "-40px 0" }, { translate: "0 0" }], {
              duration: 1100,
              easing: "cubic-bezier(.45,0,.2,1)",
            })
          )
          return
        }
        M.current.nudge = -46
        M.current.nudgeB = 0.45
        kick()
        later(() => {
          M.current.nudge = 0
          M.current.nudgeB = 0
          kick()
        }, 700)
      }, 1500)
    }
    // Úvodní stránka: až po dohraném příjezdu (dřív šťouchlo do
    // karet uprostřed jejich skoků).
    const ch = chapterRef.current
    const pan = ch?.trackOn ? ch.panIn : null
    if (!pan || pan.get() >= 0.999) {
      run()
      return
    }
    const off = pan.on("change", (v) => {
      if (v < 0.999) return
      off()
      run()
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown])

  /* --------------------------------------- šipky, tah, kolečko, klávesy -- */
  const prev = () => goTo(M.current.cur - 1, true)
  const next = () => goTo(M.current.cur + 1, true)

  const onPointerDown = (e: ReactPointerEvent<HTMLUListElement>) => {
    const m = M.current
    m.moved = false
    delete e.currentTarget.dataset.moved
    if (!stageRef.current || e.button) return
    m.dragging = true
    m.dx0 = e.clientX
    m.tx0 = m.target
    m.pid = e.pointerId
  }
  const onPointerMove = (e: ReactPointerEvent<HTMLUListElement>) => {
    const m = M.current
    if (!m.dragging) return
    const d = e.clientX - m.dx0
    if (Math.abs(d) > 5 && !m.moved) {
      m.moved = true
      try {
        e.currentTarget.setPointerCapture(m.pid)
      } catch {
        /* ukazatel už je pryč */
      }
      e.currentTarget.dataset.drag = ""
      // Klik po tažení nesmí otevřít okno aktivity (ChromeProvider ho přeskočí).
      e.currentTarget.dataset.moved = ""
    }
    m.target = Math.max(-m.maxX - 60, Math.min(60, m.tx0 + d))
    kick()
  }
  const endDrag = (e: ReactPointerEvent<HTMLUListElement>) => {
    const m = M.current
    if (!m.dragging) return
    m.dragging = false
    delete e.currentTarget.dataset.drag
    goTo(nearest(m.target), !!chapterRef.current?.trackOn && m.moved)
  }
  const onClickCapture = (e: MouseEvent<HTMLUListElement>) => {
    delete e.currentTarget.dataset.moved
    if (M.current.moved) {
      e.preventDefault()
      e.stopPropagation()
      M.current.moved = false
    }
  }

  /**
   * Tab na kartu mimo záběr: prohlížeč by ji „doscrolloval" posunem `.rail`
   * (overflow: hidden jde posunout skriptem i fokusem) a rozbil by transform
   * řady. Místo toho se řada posune na ni.
   */
  const onTrackFocus = (e: FocusEvent<HTMLUListElement>) => {
    if (!stageRef.current) return
    const card = (e.target as HTMLElement).closest<HTMLElement>("[data-card]")
    const rail = railRef.current
    if (!card || !rail) return
    const reset = () => {
      rail.scrollLeft = 0
      rail.scrollTop = 0
    }
    reset()
    requestAnimationFrame(reset)
    goTo(Number(card.dataset.i) || 0, false)
  }

  /**
   * Kolečko nad kartami (a trasou pod nimi) listuje kartami, stránka stojí
   * (klient 4. 12. 2026: „v kartách scrolluj jen v komponentě"). Jedno gesto
   * = jedna karta; setrvačnost touchpadu zámek jen prodlouží. Na první kartě
   * zpět a na poslední dál kolečko pustí stránku — nikdo v sekci neuvízne.
   * Jen když je řada celá v okně (sekce dojela), ne při příjezdu.
   * Prudké gesto (rychlé točení kolečkem / švih touchpadem) karty přeskočí
   * a pustí stránku dál — kdo jen projíždí, nemusí listovat pěti kartami.
   */
  useEffect(() => {
    const zones = [railRef.current, routeRef.current].filter(Boolean) as HTMLElement[]
    if (!zones.length) return
    let acc = 0
    let lockUntil = 0
    let lastAt = 0
    /** součet |delta| v souvislém gestu a „pustit stránku do konce gesta" */
    let burst = 0
    let free = false
    const SKIP = 1200
    const STEP_MS = 380
    const settled = () => {
      // Úvodní stránka: příjezd musí dohrát a stránka už stát v úseku
      // řady. Dřív stačilo, že řada svisle sedí v okně — to platí i během
      // jízdy, takže kolečko nad kartami listovalo (seekTrack) a stránka
      // skočila přes celý nástup.
      const ch = chapterRef.current
      if (ch?.trackOn) {
        if (ch.panIn.get() < 0.999) return false
        const y0 = ch.trackY(0)
        if (Number.isFinite(y0) && window.scrollY < y0 - 4) return false
        // za řadou (zastavení a jízda do strany na tým) jede stránka — jinak by
        // kolečko zpátky uprostřed jízdy skočilo rovnou na předposlední kartu
        const y1 = ch.trackY(1)
        if (Number.isFinite(y1) && window.scrollY > y1 + 4) return false
      }
      const r = railRef.current?.getBoundingClientRect()
      const vh = document.documentElement.clientHeight
      return !!r && r.top >= -2 && r.bottom <= vh + 2
    }
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || !settled()) return
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
      const dir = Math.sign(d)
      if (!dir) return
      const at = performance.now()
      if (at - lastAt > 300) {
        burst = 0
        free = false
      }
      burst += Math.abs(d) * (e.deltaMode === 1 ? 33 : 1)
      if (burst > SKIP) free = true
      if (free) {
        lastAt = at
        acc = 0
        return
      }
      const cur = M.current.cur
      const last = nRef.current - 1
      // na kraji ven → stránka
      if ((dir < 0 && cur <= 0) || (dir > 0 && cur >= last)) {
        acc = 0
        return
      }
      e.preventDefault()
      e.stopPropagation()
      const now = performance.now()
      if (now - lastAt > 220) acc = 0
      lastAt = now
      if (now < lockUntil) {
        // doběh téhož gesta drží zámek
        lockUntil = Math.max(lockUntil, now + 160)
        return
      }
      acc += d
      if (Math.abs(acc) < 24) return
      acc = 0
      lockUntil = now + STEP_MS
      goTo(cur + dir, true)
    }
    zones.forEach((z) => z.addEventListener("wheel", onWheel, { passive: false }))
    return () => zones.forEach((z) => z.removeEventListener("wheel", onWheel))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goTo])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight") {
      next()
      e.preventDefault()
    } else if (e.key === "ArrowLeft") {
      prev()
      e.preventDefault()
    }
  }

  /* ------------------------------------------------------ glitche -- */
  /** Stopa jiného jména přes boční nápis (prototyp `sideGlitch`). */
  const sideGlitch = useCallback(
    (name?: string) => {
      const sideV = sideVRef.current
      const vg = vgRef.current
      if (!stageRef.current || !sideV || !vg) return
      const L = sideV.getBoundingClientRect().height
      vg.textContent = (name || items[(Math.random() * items.length) | 0]?.title || "").toUpperCase()
      vg.style.setProperty("--gfs", "100px")
      const len = vg.getBoundingClientRect().height || 1
      vg.style.setProperty("--gfs", `${Math.min((100 * L) / len, parseFloat(getComputedStyle(sideV).fontSize))}px`)
      const steps = 2 + ((Math.random() * 3) | 0)
      let k = 0
      const step = () => {
        if (k++ >= steps) {
          delete vg.dataset.on
          return
        }
        const a = Math.random() * 70
        const b = Math.max(0, 100 - a - (6 + Math.random() * 20))
        vg.style.setProperty("--a", `${a}%`)
        vg.style.setProperty("--b", `${b}%`)
        vg.dataset.on = ""
        later(step, 80 + Math.random() * 120)
      }
      step()
    },
    [items, later]
  )

  const onCardEnter = (index: number, e: ReactPointerEvent<HTMLElement>) => {
    if (M.current.dragging || glitchStops.current.has(index)) return
    hoveringRef.current = index
    if (!fxOnRef.current || e.pointerType === "touch") return
    markFocus()
    const card = e.currentTarget
    const cv = card.querySelector("canvas")
    if (cv) glitchStops.current.set(index, photoGlitch(cv, card.querySelector("img")))
    sideGlitch(items[index]?.title)
  }
  const onCardLeave = (index: number) => {
    hoveringRef.current = null
    glitchStops.current.get(index)?.()
    glitchStops.current.delete(index)
  }

  /* klidné smyčky: drobné záškuby karet, probliknutí slov v pozadí, boční nápis */
  useEffect(() => {
    if (!running || !stage || !fxOn) return
    const local = new Set<number>()
    const loop = (fn: () => void, base: number, spread: number) => {
      const tick = () => {
        const id = window.setTimeout(() => {
          local.delete(id)
          fn()
          tick()
        }, base + Math.random() * spread)
        local.add(id)
      }
      tick()
    }
    const stops: (() => void)[] = []

    /* Volnoběh se ptá hierarchie glitchů (motion/glitch): fotky = dust,
       slova v pozadí a boční nápis = echo; při scrollu a po najetí ticho. */
    loop(
      () => {
        if (!mayIdle("dust")) return
        const free = cardEls().filter((c) => {
          const r = c.getBoundingClientRect()
          return !c.matches(":hover") && r.right > 0 && r.left < window.innerWidth
        })
        if (free.length) stops.push(microGlitch(free[(Math.random() * free.length) | 0]))
        if (stops.length > 8) stops.splice(0, stops.length - 8)
      },
      2200,
      2600
    )

    loop(
      () => {
        const faint = faintRef.current
        if (!faint || !faint.children.length || !mayIdle("echo")) return
        const el = faint.children[(Math.random() * faint.children.length) | 0] as HTMLElement
        el.removeAttribute("data-gx")
        void el.offsetWidth
        el.setAttribute("data-gx", "")
        later(() => el.removeAttribute("data-gx"), 470)
        if (el.dataset.word !== undefined) {
          const old = el.textContent || ""
          let nw = WORDS[(Math.random() * WORDS.length) | 0]
          if (nw === old) nw = WORDS[(WORDS.indexOf(nw) + 2) % WORDS.length]
          later(() => {
            el.textContent = nw
          }, 160)
        }
      },
      5000,
      5000
    )

    loop(
      () => {
        if (hoveringRef.current === null && mayIdle("echo")) sideGlitch()
      },
      7000,
      6000
    )

    return () => {
      local.forEach((id) => clearTimeout(id))
      stops.forEach((stop) => stop())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, stage, fxOn, sideGlitch])

  /* míček skákající po kartách */
  const flyOn = fxOn && ground
  useEffect(() => {
    if (!flyOn || !stage) return
    const pin = pinRef.current
    const rail = railRef.current
    const track = trackRef.current
    const fly = flyRef.current
    const ball = bballRef.current
    const ovl = ovlRef.current
    if (!pin || !rail || !track || !fly || !ball || !ovl) return
    return runFlyBall({
      pin,
      rail,
      track,
      fly,
      ball,
      ovl,
      trickClass: s.trick,
      puffClass: s.puff,
      paused: () =>
        document.hidden ||
        !inViewRef.current ||
        !!chapterRef.current?.offRef.current ||
        hoveringRef.current !== null ||
        M.current.dragging,
    })
  }, [flyOn, stage])

  /* ---------------------------------------------------------------- render -- */
  const titleNode =
    at >= 0 ? (
      <>
        {title.slice(0, at)}
        <span className={s.u}>
          {title.slice(at, at + accent.length)}
          <svg viewBox="0 0 200 20" preserveAspectRatio="none" aria-hidden="true">
            <path pathLength={1} d="M3 13 C 50 5, 120 4, 197 10" />
          </svg>
        </span>
        {title.slice(at + accent.length)}
      </>
    ) : (
      title
    )

  const trackId = "aktivity-rada"

  return (
    <section
      id="aktivity"
      className={s.root}
      aria-labelledby="aktivity-titulek"
      data-in={shown ? "" : undefined}
      data-stage={stage ? "" : undefined}
    >
      <svg className={s.defs} width="0" height="0" aria-hidden="true" focusable="false">
        <filter id={ROUGH_ID}>
          <feTurbulence baseFrequency=".04" numOctaves={2} seed={4} />
          <feDisplacementMap in="SourceGraphic" scale={9} />
        </filter>
      </svg>

      <div
        ref={pinRef}
        className={s.pin}
        style={{ "--edge": EDGE, "--nc": NOTE_EDGE } as CSSProperties}
        onKeyDown={onKeyDown}
        data-ground={ground ? "" : undefined}
      >
        <div className={s.grain} aria-hidden="true" />
        {fxOn && ground && <canvas ref={fxRef} className={s.fx} aria-hidden="true" />}

        <div ref={faintRef} className={s.faint} aria-hidden="true" style={{ "--rough": `url(#${ROUGH_ID})` } as CSSProperties}>
          <svg style={{ left: "62%", top: "84%", width: "12%" }} viewBox="0 0 240 120">
            <path d="M8 100 C 60 10, 170 -6, 230 60 M 210 34 L 232 62 L 200 74" />
          </svg>
          <span className={s.ft} data-word="" style={{ left: "30%", top: "90%", transform: "rotate(-3deg)" }}>
            flow
          </span>
        </div>

        <div ref={sideRef} className={s.side} aria-hidden="true" data-pan-text="5">
          <span ref={sideVRef} className={s.v}>
            {SIDE_WORD}
          </span>
          <span ref={vgRef} className={s.vg} />
        </div>

        <div ref={headRef} className={s.head}>
          <div className={s.intro}>
            <p className={s.kicker} {...kickerAttrs} data-pan-text="0">
              {kicker}
            </p>
            <h2 id="aktivity-titulek" className={s.title} {...ed(block, "title")} data-pan-text="1">
              {titleNode}
            </h2>
            <p className={s.sub} {...ed(block, itemFieldPath(block, "sub"))} data-pan-text="2">
              {markAt >= 0 ? (
                <>
                  {sub.slice(0, markAt)}
                  <b>{subMark}</b>
                  {sub.slice(markAt + subMark.length)}
                </>
              ) : (
                sub
              )}
            </p>
          </div>
          <div className={s.nav} data-pan-text="3">
            <button
              type="button"
              className={s.arrow}
              aria-label="Předchozí aktivita"
              aria-controls={trackId}
              aria-disabled={cur === 0}
              onClick={prev}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M20 12H5M11 6l-6 6 6 6" />
              </svg>
            </button>
            <button
              type="button"
              className={s.arrow}
              aria-label="Další aktivita"
              aria-controls={trackId}
              aria-disabled={cur === n - 1}
              onClick={next}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 12h15M13 6l6 6-6 6" />
              </svg>
            </button>
            <SmartLink href={buttonHref} className={s.all} {...ed(button, "label")}>
              <span>{buttonLabel}</span>
            </SmartLink>
          </div>
        </div>

        {flyOn && (
          <div ref={flyRef} className={s.fly} aria-hidden="true">
            <svg ref={ovlRef} className={s.ovl} />
            <span ref={bballRef} className={s.bball}>
              <i>
                <i />
              </i>
            </span>
          </div>
        )}

        <svg ref={arcsRef} className={s.arcs} aria-hidden="true" />

        <div ref={railRef} className={s.rail}>
          <ul
            ref={trackRef}
            id={trackId}
            className={s.track}
            role="list"
            aria-label="Aktivity"
            data-cursor="táhni ↔"
            data-cursor-variant="drag"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onClickCapture={onClickCapture}
            onFocus={onTrackFocus}
          >
            {items.map((activity, i) => (
              <li key={`${activity.title}-${i}`} className={s.slot}>
                <ActivityCard
                  activity={activity}
                  index={i}
                  current={i === cur}
                  titleAttrs={ed(cards, activity.edit.title)}
                  descAttrs={ed(cards, activity.edit.desc)}
                  imageAttrs={ed(cards, activity.edit.image, "image")}
                  start={i === 0 ? { text: startText, attrs: startAttrs } : undefined}
                  onEnter={onCardEnter}
                  onLeave={onCardLeave}
                />
              </li>
            ))}
          </ul>
        </div>

        <div ref={routeRef} className={s.route} role="group" aria-label="Přehled aktivit" data-pan-text="4">
          <svg className={s.ln} preserveAspectRatio="none" aria-hidden="true">
            <line x1="0" y1="1" x2="100%" y2="1" />
          </svg>
          <span className={s.fill} aria-hidden="true" />
          {/* Skoky mezi zastávkami — trasa jako parkourová linka, ne rovná čára. */}
          {items.slice(1).map((activity, i) => (
            <i
              key={`hop-${activity.title}-${i}`}
              className={s.hop}
              aria-hidden="true"
              data-on={i < cur ? "" : undefined}
              style={{ left: `${(i / (n - 1)) * 100}%`, width: `${100 / (n - 1)}%` } as CSSProperties}
            />
          ))}
          {items.map((activity, i) => (
            <button
              key={`${activity.title}-${i}`}
              type="button"
              className={s.stop}
              style={{ left: `${n > 1 ? (i / (n - 1)) * 100 : 0}%` }}
              aria-label={`${activity.no} ${activity.title}`}
              aria-controls={trackId}
              aria-current={i === cur ? "true" : undefined}
              data-on={i === cur ? "" : undefined}
              data-seen={i < cur ? "" : undefined}
              onClick={() => goTo(i, true)}
            >
              <i aria-hidden="true" />
              <span aria-hidden="true">
                {activity.no} {activity.title}
              </span>
            </button>
          ))}
          <span ref={rballRef} className={s.ball} aria-hidden="true" />
        </div>
      </div>
    </section>
  )
}
