"use client"

/**
 * Hero úvodní stránky — klientská část (port `01-hlavni-stranka`, blok `hero`).
 *
 *   - arch s fotkou (natržený papír) hraný jako film: záběry 01/02/03 se po
 *     5,6 s střídají a s nimi zvýraznění „Lidi / Místa / Příležitosti"
 *   - časový kód, značky na fotce, zrno, řádky
 *   - „Vítej zpět · Pokračuj: …" pro vracejícího se návštěvníka (localStorage)
 *   - pravá lišta rychlého vstupu (Rail) + klávesy 1–5, Esc
 *   - běžící pás (Ticker)
 *
 * Vstup čeká na bránu preloaderu (`go`), film na podklad (`ground`).
 * Smyčky stojí, když hero není vidět nebo je karta na pozadí.
 */

import { useAtRest } from "@/fx/rest"
import { editable } from "@c3studium/valecms/edit"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock, CopyButton } from "@lib/util/site-copy"
import { itemFieldPath, itemText } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useGate } from "@/motion/LoadProvider"
import { useHeavyFx } from "@/providers/PerformanceProvider"
import Image from "next/image"
import type { CSSProperties, MouseEvent, PointerEvent, ReactNode } from "react"
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"

import { useChapter, useChapterOff } from "../Scroll/context"
import { FOCUS_MS, HERO_COPY, RAIL_COPY, TILES, staleTile, type TileKey } from "./data"
import { createFilm, type Film } from "./film"
import { coverSampler, makeGlitch, type Glitch } from "./glitch"
import { tapeIn, tapeOut } from "./tape"
import Rail, { type RailTile } from "./Rail"
import s from "./style.module.scss"
import Ticker from "./Ticker"
import type { HeroShapes } from "./torn"

type Props = {
  hero: CopyBlock | null
  rail: CopyBlock | null
  ticker: CopyBlock | null
  cta: CopyButton | null
  photo: string
  photoAlt: string
  tilePhotos: string[]
  shapes: HeroShapes
}

/** Rozvržení s lištou ve sloupci vpravo a vodorovnými dlaždicemi (= h(sm), mimo telefon na šířku). */
const DESKTOP_QUERY = "(min-width: 900px) and (orientation: landscape) and (min-height: 521px)"

const LS_VISITS = "fom:visits"
const LS_LAST = "fom:last"
const lsGet = (k: string): string | null => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
const lsSet = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v)
  } catch {
    /* soukromý režim apod. */
  }
}

/* Návštěva se počítá jednou za načtení stránky — ne při každém připojení
   komponenty (StrictMode, návrat na úvodní stránku bez reloadu). */
let visitsThisLoad: number | null = null

const ed = (block: CopyBlock | null, path: string | undefined) =>
  path && block ? editable(block, path) : {}
const edItem = (block: CopyBlock | null, label: string) =>
  ed(block, itemFieldPath(block ?? undefined, label))

const round = (n: number) => Math.round(n * 10) / 10

/** Odkaz podle cíle: kotva na stránce / stránka webu (přes /cz) / jinam. */
function SmartLink({
  href,
  className,
  style,
  onClick,
  children,
}: {
  href: string
  className?: string
  style?: CSSProperties
  onClick?: (e: MouseEvent<HTMLAnchorElement>) => void
  children: ReactNode
}) {
  if (href.startsWith("/")) {
    return (
      <LocalizedClientLink href={href} className={className} style={style} onClick={onClick}>
        {children}
      </LocalizedClientLink>
    )
  }
  const external = /^https?:\/\//i.test(href)
  return (
    <a
      href={href}
      className={className}
      style={style}
      onClick={onClick}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      {children}
    </a>
  )
}

type TileGlitch = { g: Glitch; t: number }

export default function HeroClient({ hero, rail, ticker, cta, photo, photoAlt, tilePhotos, shapes }: Props) {
  useEditRerender()
  const { go, ground } = useGate()
  const rm = useSiteReducedMotion()
  const { on: heavy } = useHeavyFx("hero-film", { kind: "2d", weight: "heavy" })
  const fx = heavy && !rm
  const headingId = "hero-title-" + useId().replace(/[^a-zA-Z0-9_-]/g, "")

  /* ── texty ── */
  const title = hero?.title?.trim() || HERO_COPY.title
  const headline = hero?.headline?.trim() || HERO_COPY.headline
  const sub = HERO_COPY.sub.map((fallback, i) => itemText(hero ?? undefined, `sub.${i + 1}`, fallback))
  const real = itemText(hero ?? undefined, "real", HERO_COPY.real)
  const welcome = itemText(hero ?? undefined, "welcome", HERO_COPY.welcome)
  const resume = itemText(hero ?? undefined, "resume", HERO_COPY.resume)
  const ctaLabel = cta?.label?.trim() || HERO_COPY.cta
  const ctaHref = cta?.href?.trim() || HERO_COPY.ctaHref

  const railTitle = rail?.title?.trim() || RAIL_COPY.title
  const railTitleShort = railTitle.split(/\s+/).pop() || railTitle
  const railTitleReturning = rail?.headline?.trim() || RAIL_COPY.titleReturning
  const keysLabel = itemText(rail ?? undefined, "klavesy", RAIL_COPY.keys)
  const lastLabel = itemText(rail ?? undefined, "naposledy", RAIL_COPY.last)

  const tiles: RailTile[] = useMemo(
    () =>
      TILES.map((t, i) => {
        const label = `0${i + 1}`
        const index = rail?.items?.findIndex((item) => item.label === label) ?? -1
        const found = index >= 0 ? rail?.items?.[index] : undefined
        const item = staleTile(t.k, found?.value) ? undefined : found
        return {
          k: t.k,
          name: item?.value?.trim() || t.t,
          note: item?.note?.trim() || t.st,
          href: t.href,
          photo: tilePhotos[i] || `/fom/home/hero/${t.k}.jpg`,
          item: index >= 0 ? index : null,
          torn: shapes.tiles[i]?.torn ?? "none",
          flat: shapes.tiles[i]?.flat ?? "none",
        }
      }),
    [rail, tilePhotos, shapes]
  )

  /* ── stav ── */
  const [mounted, setMounted] = useState(false)
  const [returning, setReturning] = useState(false)
  const [last, setLast] = useState<TileKey>("tabory")
  const [intro, setIntro] = useState(true)
  const [ready, setReady] = useState(false)
  const [focus, setFocusState] = useState<number | null>(null)
  const [tickKey, setTickKey] = useState(0)
  const [shot, setShot] = useState(2)
  const [active, setActive] = useState(-1)
  const [live, setLive] = useState(false)
  const [inView, setInView] = useState(true)
  const [pageVisible, setPageVisible] = useState(true)
  const [desktop, setDesktop] = useState(false)
  const [stageSize, setStageSize] = useState<{ w: number; h: number } | null>(null)
  const [glitchEpoch, setGlitchEpoch] = useState(0)

  // + hero schovaný pod další kapitolou úvodní stránky (Scroll/Chapter)
  const chapterOff = useChapterOff()
  const atRest = useAtRest()
  const running = inView && pageVisible && !chapterOff && !atRest

  /* ── refs ── */
  const rootRef = useRef<HTMLElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const photoRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const tcRef = useRef<HTMLParagraphElement>(null)
  const tilesRef = useRef<HTMLDivElement>(null)
  const tileEls = useRef<(HTMLAnchorElement | null)[]>([])
  const tileCanvases = useRef<(HTMLCanvasElement | null)[]>([])
  const tileImgs = useRef<(HTMLImageElement | null)[]>([])
  const filmRef = useRef<Film | null>(null)
  const filmCut = useRef(false)
  const focusRef = useRef<number | null>(null)
  const activeRef = useRef(-1)
  const leaveT = useRef<number | undefined>(undefined)
  const openT = useRef<number | undefined>(undefined)
  const glitches = useRef<Map<number, TileGlitch>>(new Map())
  const desktopRef = useRef(false)
  const inViewRef = useRef(true)
  const fxRef = useRef(fx)
  fxRef.current = fx
  const runningRef = useRef(running)
  runningRef.current = running
  desktopRef.current = desktop
  inViewRef.current = inView

  /* Ref callbacky pro dlaždice — stabilní, ať se při každém renderu nepřepojují. */
  const tileRefFns = useMemo(
    () => TILES.map((_, i) => (el: HTMLAnchorElement | null) => void (tileEls.current[i] = el)),
    []
  )
  const tileCanvasFns = useMemo(
    () => TILES.map((_, i) => (el: HTMLCanvasElement | null) => void (tileCanvases.current[i] = el)),
    []
  )
  const tileImgFns = useMemo(
    () => TILES.map((_, i) => (el: HTMLImageElement | null) => void (tileImgs.current[i] = el)),
    []
  )

  /* ── návštěvník: nový / vracející se, naposledy otevřená sekce ── */
  useEffect(() => {
    if (visitsThisLoad === null) {
      visitsThisLoad = (Number(lsGet(LS_VISITS)) || 0) + 1
      lsSet(LS_VISITS, String(visitsThisLoad))
    }
    setReturning(visitsThisLoad > 1)
    const stored = lsGet(LS_LAST)
    if (stored && TILES.some((t) => t.k === stored)) setLast(stored as TileKey)
    setMounted(true)
  }, [])

  /* ── rozvržení (desktop = lišta ve sloupci) ── */
  useEffect(() => {
    const mq = window.matchMedia(DESKTOP_QUERY)
    const sync = () => setDesktop(mq.matches)
    sync()
    mq.addEventListener("change", sync)
    return () => mq.removeEventListener("change", sync)
  }, [])

  /* ── viditelnost: v záběru + karta v popředí ── */
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const io = new IntersectionObserver(([e]) => setInView(e.isIntersecting), { threshold: 0 })
    io.observe(root)
    const onVis = () => setPageVisible(!document.hidden)
    onVis()
    document.addEventListener("visibilitychange", onVis)
    return () => {
      io.disconnect()
      document.removeEventListener("visibilitychange", onVis)
    }
  }, [])

  /* ── rozměr archu (značky) + film + zneplatnění glitchů dlaždic ── */
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    let t: number | undefined
    const ro = new ResizeObserver(() => {
      setStageSize({ w: stage.clientWidth, h: stage.clientHeight })
      filmRef.current?.resize()
      clearTimeout(t)
      t = window.setTimeout(() => {
        glitches.current.forEach((o) => {
          clearTimeout(o.t)
          o.g.destroy()
        })
        glitches.current.clear()
        setGlitchEpoch((n) => n + 1)
      }, 200)
    })
    ro.observe(stage)
    return () => {
      ro.disconnect()
      clearTimeout(t)
    }
  }, [])

  /* ── film ── */
  useEffect(() => {
    if (!fx || !ground) return
    const img = imgRef.current
    const canvas = canvasRef.current
    const ph = photoRef.current
    if (!img || !canvas || !ph) return
    let film: Film | null = null
    const start = () => {
      if (film) return
      film = createFilm({
        photo: ph,
        img,
        canvas,
        tc: tcRef.current,
        onShot: setShot,
        onLive: () => setLive(true),
      })
      filmRef.current = film
      if (focusRef.current !== null) {
        film.cutTo(focusRef.current, true)
        filmCut.current = true
      }
      film.setRunning(runningRef.current)
    }
    if (img.complete && img.naturalWidth) start()
    else img.addEventListener("load", start, { once: true })
    return () => {
      img.removeEventListener("load", start)
      film?.destroy()
      filmRef.current = null
      filmCut.current = false
      setLive(false)
    }
  }, [fx, ground])

  useEffect(() => {
    filmRef.current?.setRunning(running)
  }, [running, live])

  /* ── záběry 01/02/03 ── */
  const setFocus = useCallback((n: number) => {
    focusRef.current = n
    setFocusState(n)
    setTickKey((k) => k + 1)
    const film = filmRef.current
    if (film) {
      film.cutTo(n, !filmCut.current)
      filmCut.current = true
    } else {
      setShot(n)
    }
  }, [])

  useEffect(() => {
    if (!ready || !running || rm || focus === null) return
    const t = window.setTimeout(() => setFocus((focus + 1) % 3), FOCUS_MS)
    return () => clearTimeout(t)
  }, [ready, running, rm, focus, tickKey, setFocus])

  /* Po návratu do záběru běží proužek pod číslem znovu od začátku, aby seděl s časovačem. */
  const wasRunning = useRef(running)
  useEffect(() => {
    if (running && !wasRunning.current) setTickKey((k) => k + 1)
    wasRunning.current = running
  }, [running])

  /* ── vstup: první návštěva dostane celou stavbu, vracející se lištu hned ── */
  const played = useRef(false)
  useEffect(() => {
    if (!go || !mounted || played.current) return
    played.current = true
    let cancelled = false
    let raf = 0
    let t: number | undefined
    const play = () => {
      if (cancelled) return
      setIntro(!returning)
      raf = requestAnimationFrame(() => {
        raf = requestAnimationFrame(() => {
          setReady(true)
          setFocus(returning ? 0 : 2)
        })
      })
      t = window.setTimeout(() => setIntro(false), 1700)
    }
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts
    if (fonts?.ready) fonts.ready.then(play, play)
    else play()
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      clearTimeout(t)
      // Odpojení uprostřed vstupu (StrictMode): pustit ho znovu.
      played.current = false
    }
  }, [go, mounted, returning, setFocus])

  /* ── glitch dlaždic ── */
  const tileGlitch = useCallback((i: number): TileGlitch | null => {
    if (!fxRef.current) return null
    const have = glitches.current.get(i)
    if (have) return have
    const cv = tileCanvases.current[i]
    const img = tileImgs.current[i]
    const zz = cv?.parentElement
    if (!cv || !img || !zz) return null
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
    cv.width = Math.max(1, Math.round(zz.offsetWidth * dpr))
    cv.height = Math.max(1, Math.round(zz.offsetHeight * dpr))
    // object-position fotky: 70 % 50 % na desktopu, 50 % 40 % ve svislé liště
    const sample = desktopRef.current
      ? coverSampler(img, cv.width, cv.height, 0.7, 0.5, 2 * dpr)
      : coverSampler(img, cv.width, cv.height, 0.5, 0.4, 2 * dpr)
    if (!sample) return null
    const g = makeGlitch(cv, { dpr, sample, sizes: [2, 3, 4, 5, 7], modes: ["pix", "pix", "pix", "bw", "bw", "grey"] })
    const o = { g, t: 0 }
    glitches.current.set(i, o)
    return o
  }, [])

  const colourIn = useCallback(
    (i: number) => {
      const o = tileGlitch(i)
      if (!o) return
      o.g.burst(7)
      clearTimeout(o.t)
      const loop = () => {
        o.t = window.setTimeout(() => {
          o.g.spawn(1 + ((Math.random() * 2) | 0), [2, 6])
          loop()
        }, 1600 + Math.random() * 1800)
      }
      loop()
    },
    [tileGlitch]
  )

  const colourOut = useCallback((i: number) => {
    const o = glitches.current.get(i)
    if (!o) return
    clearTimeout(o.t)
    o.g.spawn(3, [2, 5])
  }, [])

  /* Úklid všech glitchů při odpojení. */
  useEffect(() => {
    const map = glitches.current
    return () => {
      map.forEach((o) => {
        clearTimeout(o.t)
        o.g.destroy()
      })
      map.clear()
    }
  }, [])

  /* Svislá lišta (tablet, telefon): všechny dlaždice „žijí" — občasný glitch na každé. */
  useEffect(() => {
    if (desktop || !running || !ready || !fx) return
    TILES.forEach((_, i) => colourIn(i))
    return () => TILES.forEach((_, i) => colourOut(i))
  }, [desktop, running, ready, fx, glitchEpoch, colourIn, colourOut])

  /* ── aktivace dlaždice (desktop: najetí, fokus, klávesa) ── */
  const activate = useCallback(
    (i: number) => {
      clearTimeout(leaveT.current)
      if (i === activeRef.current) return
      if (!desktopRef.current) return
      const prev = activeRef.current
      if (prev >= 0) {
        colourOut(prev)
        const el = tileEls.current[prev]
        if (el) tapeOut(el, rm)
      }
      activeRef.current = i
      setActive(i)
      if (i >= 0) {
        colourIn(i)
        const el = tileEls.current[i]
        if (el) tapeIn(el, i, rm)
        filmRef.current?.poke()
      }
    },
    [colourIn, colourOut, rm]
  )

  /* Hero mimo záběr: aktivní dlaždice zhasne (a s ní smyčka glitche). */
  useEffect(() => {
    if (!running && !atRest) activate(-1)
  }, [running, atRest, activate])

  /* Přechod na telefonní rozvržení: zrušit aktivní dlaždici. */
  useEffect(() => {
    if (!desktop && activeRef.current >= 0) {
      colourOut(activeRef.current)
      activeRef.current = -1
      setActive(-1)
    }
  }, [desktop, colourOut])

  /* ── otevření sekce ── */
  const open = useCallback(
    (i: number, e?: MouseEvent<HTMLAnchorElement>) => {
      const t = TILES[i]
      if (!t) return
      lsSet(LS_LAST, t.k)
      setLast(t.k)
      if (t.href.startsWith("#") && !e?.defaultPrevented) {
        e?.preventDefault()
        activate(-1)
        scrollWithLenis(t.href, { immediate: rm })
      }
    },
    [activate, rm]
  )

  const onHashClick = useCallback(
    (e: MouseEvent<HTMLAnchorElement>, href: string) => {
      if (!href.startsWith("#") || href.length < 2) return
      e.preventDefault()
      scrollWithLenis(href, { immediate: rm })
    },
    [rm]
  )

  /* ── klávesy 1–5 (otevřou dlaždici), Esc ── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || e.repeat) return
      const target = e.target as HTMLElement | null
      if (target && (/^(input|textarea|select)$/i.test(target.tagName) || target.isContentEditable)) return
      if (!inViewRef.current) return
      if (e.key === "Escape") {
        activate(-1)
        return
      }
      const n = Number(e.key)
      if (n >= 1 && n <= TILES.length && Number.isInteger(n)) {
        activate(n - 1)
        clearTimeout(openT.current)
        openT.current = window.setTimeout(() => tileEls.current[n - 1]?.click(), 380)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("keydown", onKey)
      clearTimeout(openT.current)
      clearTimeout(leaveT.current)
    }
  }, [activate])

  /* ── handlery lišty ── */
  const onTileEnter = useCallback(
    (i: number, e: PointerEvent) => {
      if (e.pointerType === "mouse") activate(i)
    },
    [activate]
  )
  const onTileBlur = useCallback(() => {
    clearTimeout(leaveT.current)
    leaveT.current = window.setTimeout(() => activate(-1), 60)
  }, [activate])
  const onRailLeave = useCallback(
    (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return
      clearTimeout(leaveT.current)
      leaveT.current = window.setTimeout(() => activate(-1), 220)
    },
    [activate]
  )

  /* ── značky na fotce ── */
  const marks = useMemo(() => {
    if (!stageSize || !stageSize.w || !stageSize.h) return null
    const { w, h } = stageSize
    const cross = (x: number, y: number, z: number) =>
      `M${round(x - z)} ${round(y)}H${round(x + z)}M${round(x)} ${round(y - z)}V${round(y + z)}`
    const ax = w * 0.52
    const ay = h * 0.14
    const arrow = `M${round(ax)} ${round(ay + 22)} C ${round(ax + 18)} ${round(ay + 4)}, ${round(ax + 44)} ${round(ay - 4)}, ${round(ax + 70)} ${round(ay)} M${round(ax + 60)} ${round(ay - 8)} L${round(ax + 71)} ${round(ay)} L${round(ax + 59)} ${round(ay + 7)}`
    return {
      viewBox: `0 0 ${w} ${h}`,
      dashV: `M${round(w * 0.33)} 0 V${h}`,
      dashH: `M0 ${round(h * 0.86)} H${w}`,
      crosses: [cross(w * 0.33, h * 0.86, 10), cross(30, h - 34, 14), cross(w - 28, 30, 9)],
      crossY: cross(w * 0.66, h * 0.2, 11),
      arrow,
    }
  }, [stageSize])

  const lastTile = tiles.find((t) => t.k === last) ?? tiles[1]
  const lastIndex = tiles.indexOf(lastTile)

  const rootStyle = { "--dur": `${FOCUS_MS}ms` } as CSSProperties
  const sheetStyle = { "--tear": shapes.tear, "--rim": shapes.rim } as CSSProperties
  const ctaStyle = { "--ctaT": shapes.ctaTop, "--ctaR": shapes.ctaRim } as CSSProperties

  return (
    <section
      id="hero"
      ref={rootRef}
      className={s.root}
      style={rootStyle}
      aria-labelledby={headingId}
      data-ret={returning || undefined}
      data-ready={ready || undefined}
      data-paused={!running || undefined}
    >
      <div className={s.hero}>
        {/* data-tear-piece: tahle karta se při odchodu utrhne (Scroll/Tear) — pravý sloupec a pruh pod čarou zůstanou */}
        <div className={s.sheet} style={sheetStyle} data-tear-piece="">
          <i className={s.shd} aria-hidden="true" />
          <div className={s.stage} ref={stageRef} data-f={focus ?? 2} data-dim={active >= 0 || undefined}>
            <div className={s.photo} ref={photoRef} data-live={live || undefined}>
              <Image
                ref={imgRef}
                src={photo}
                alt={photoAlt}
                fill
                priority
                sizes="(orientation: landscape) and (min-width: 900px) 80vw, 100vw"
                className={s.photoImg}
                {...(hero ? editable(hero, "image", "image") : {})}
              />
              {fx ? <canvas ref={canvasRef} className={s.photoCanvas} aria-hidden="true" /> : null}
            </div>
            <div className={s.ytint} aria-hidden="true" />
            <div className={s.vig} aria-hidden="true" />
            <div className={s.scan} aria-hidden="true" />
            <div className={s.shade} aria-hidden="true" />
            <div className={s.stageGrain} aria-hidden="true" />
            <p className={`${s.reel} ${s.reelTl}`} aria-hidden="true">
              <i />
              Reel 01 · <span>Shot 0{shot + 1}</span>
            </p>
            <p className={`${s.reel} ${s.reelBr}`} aria-hidden="true" ref={tcRef}>
              00:00:00:00
            </p>
            <svg className={s.marks} viewBox={marks?.viewBox} aria-hidden="true">
              {marks ? (
                <>
                  <path className={s.dash} d={marks.dashV} />
                  <path className={s.dash} d={marks.dashH} />
                  {marks.crosses.map((d, i) => (
                    <path key={i} className={s.cross} d={d} />
                  ))}
                  <path className={`${s.cross} ${s.crossY}`} d={marks.crossY} />
                  <path className={s.doodle} style={{ "--l": 140 } as CSSProperties} d={marks.arrow} />
                </>
              ) : null}
            </svg>

            <div className={s.idx}>
              {[0, 1, 2].map((i) => (
                <button
                  key={i}
                  type="button"
                  className={s.idxBtn}
                  aria-pressed={focus === i}
                  aria-label={`Záběr 0${i + 1}: ${sub[i]}`}
                  onClick={() => setFocus(i)}
                >
                  0{i + 1}
                  {focus === i ? <span key={tickKey} className={s.tick} aria-hidden="true" /> : null}
                </button>
              ))}
              <span className={s.rule} aria-hidden="true" />
            </div>

            <div className={s.copy}>
              <p className={s.welcome}>
                <span className={s.chip} {...edItem(hero, "welcome")}>
                  {welcome}
                </span>
                <SmartLink
                  href={lastTile.href}
                  className={s.resume}
                  onClick={(e) => open(lastIndex, e)}
                >
                  <span {...edItem(hero, "resume")}>{resume}</span> <b>{lastTile.name}</b>{" "}
                  <span className={s.resumeArrow} aria-hidden="true">
                    →
                  </span>
                </SmartLink>
              </p>
              <h1 className={s.h1} id={headingId} aria-label={`${title} ${headline.toLocaleLowerCase("cs")}.`}>
                <span className={s.ln}>
                  <span {...ed(hero, "title")}>{title}</span>
                </span>
                <span className={s.ln}>
                  <span>
                    <span {...ed(hero, "headline")}>{headline}</span>
                    <i className={s.dot} aria-hidden="true" />
                  </span>
                </span>
              </h1>
              <svg className={s.stroke} viewBox="0 0 430 26" preserveAspectRatio="none" aria-hidden="true">
                <path d="M4 18 C 90 10, 210 6, 426 4 M 60 21 C 160 15, 260 12, 380 10" />
              </svg>
              <p className={s.sub}>
                {sub.map((word, i) => (
                  <span key={i} className={s.subItem}>
                    {i > 0 ? <i aria-hidden="true">/</i> : null}
                    <span className={s.subWord} data-on={focus === i || undefined} {...edItem(hero, `sub.${i + 1}`)}>
                      {word}
                    </span>
                  </span>
                ))}
              </p>
              {/* data-tear-at: utržení vede kousek nad řádkem s „Přidej se" — tlačítko zůstane celé */}
              <div className={s.act} data-tear-at="0" data-tear-pad="20">
                <SmartLink href={ctaHref} className={s.cta} style={ctaStyle} onClick={(e) => onHashClick(e, ctaHref)}>
                  <span {...(cta ? editable(cta, "label") : {})}>{ctaLabel}</span>
                  <svg viewBox="0 0 22 12" aria-hidden="true">
                    <path d="M0 6h20M15 1l5 5-5 5" />
                  </svg>
                </SmartLink>
                <p className={s.real} {...edItem(hero, "real")}>
                  {real}
                </p>
              </div>
            </div>
          </div>
        </div>

        <Rail
          block={rail}
          tiles={tiles}
          title={railTitle}
          titleShort={railTitleShort}
          returning={returning}
          titleReturning={railTitleReturning}
          keysLabel={keysLabel}
          lastLabel={lastLabel}
          last={last}
          active={active}
          intro={intro}
          ready={ready}
          glitch={fx}
          tileRef={(i) => tileRefFns[i]}
          canvasRef={(i) => tileCanvasFns[i]}
          imgRef={(i) => tileImgFns[i]}
          tilesRef={tilesRef}
          onTileEnter={onTileEnter}
          onTileFocus={activate}
          onTileBlur={onTileBlur}
          onTileClick={open}
          onRailLeave={onRailLeave}
        />
      </div>

      <Ticker block={ticker} />
    </section>
  )
}
