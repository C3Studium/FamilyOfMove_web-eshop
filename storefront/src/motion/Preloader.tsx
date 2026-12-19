"use client"

// Opona při prvním načtení — Family of Move (prototyp `family-of-move-loader`).
//
// Značka se postaví po dílech (F, o, M ve třech částech) a žlutý míček přes ni
// proběhne jednu parkourovou linku až do „o", které se naplní. Pak značka
// odletí na místo loga v hlavičce (`[data-fom-logo]`) a podklad se prolne pryč.
// Scéna: `fom-loader/scene.ts` (SVG), data a časy: `fom-loader/data.ts`.
//
// Smlouva je stejná jako u knihovního `Preloader` z `@c3studium/valecms/motion`
// (preloader.jsx), jen hodiny jsou vlastní, protože opona umí počkat na stránku:
//
//   držení      `html[data-preload="1"]` z kořenového layoutu + `preloadCss`
//               níž schovávají `main` od prvního snímku; nárok na bránu
//               (`claimGate`) dřív, než ji LoadProvider pustí
//   značka      `[data-valecms-preloader]` na obalu opony ('run' → 'mask');
//               podle něj pojistka v layoutu pozná, že opona běží
//   brána       `ground`, když se podklad začne prolínat (stránka smí malovat),
//               `go` na konci letu do hlavičky (vstupní animace sekcí)
//   úklid       sundá `data-preload` i `data-preload-reveal`, vrátí `main`
//               inline styl, Lenis pustí za 900 ms — jako engine
//   obejití     `?nopl=1` a editační plocha Studia → hned `go`, nic se nehraje
//
// Čekání: když stránka (událost `load` + písma) není hotová v čase odletu,
// opona drží konečný stav (míček v „o" občas poskočí) — nejdéle MAX_HOLD s od
// začátku, pak letí tak jako tak. Tlumený pohyb: hotové logo krátce a prolnutí.
// Slabé zařízení (`usePerformance().heavy === false`): úsporná scéna.
//
// Hraje jen při plném načtení: SiteChrome ji připojí jednou, klientské
// přechody obstarává závoj (PageTransition).

import {
  BYPASS_PARAM,
  PRELOAD_ATTR,
  REVEAL_ATTR,
  findLenis,
  preloadCss,
  prefersReducedMotion,
  scrollToTop,
  useGate,
} from "@c3studium/valecms/motion"
import type { LenisLike } from "@c3studium/valecms/motion"
import { claimGate } from "@c3studium/valecms/motion/gate.jsx"
import { isEditSurfaceFrame } from "@c3studium/valecms/preview/frame.js"
import { useEffect, useRef, useState } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { usePerformance } from "@/providers/PerformanceProvider"

import {
  DOCK_D,
  DOCK_E,
  FADE_E,
  FADE_FROM,
  FADE_TO,
  LOCKUP,
  S,
  T_DONE,
  T_LAND,
  T_SPLIT,
  clamp,
  lerp,
  seg,
} from "./fom-loader/data"
import { buildScene, idleQuiet } from "./fom-loader/scene"
import type { Placement } from "./fom-loader/scene"
import { cubicBezier } from "framer-motion"

import { warmGlitch } from "./glitch-pieces"
import { keepScrollOnLoad } from "./SmoothScroll"
import { sfx } from "./sound/engine"
import { tornHalf, tornLine } from "./tear"
import { tick as clock, type TickHandle } from "./ticker"
import { EASE } from "./tokens"
import styles from "./Preloader.module.scss"
import { anchorStopY } from "@modules/home/Scroll/chapterStop"

const TARGET = "main"
/** Logo v hlavičce, kam značka doletí (Header.tsx). */
const LOGO_SELECTOR = "[data-fom-logo]"
/** Nejdéle tolik s od začátku se čeká na stránku; pak se letí tak jako tak (pojistka layoutu je 8–15 s). */
const MAX_HOLD = 6.5
/** Prolnutí loga v hlavičce pod doletěnou značkou (s). */
const LOGO_REVEAL = 0.3
/** Tlumený pohyb: hotové logo (s), pak prolnutí (s). */
/** Klíč v sessionStorage: celou oponu už člověk v tomhle okně viděl. */
const SEEN_KEY = "fom:opona"
const seenThisSession = () => {
  try {
    return sessionStorage.getItem(SEEN_KEY) === "1"
  } catch {
    return false
  }
}
const QUIET_SHOW = 0.7
/** Opakované načtení v okně: logo jen krátce, na `load` se nečeká (vše je
 *  v mezipaměti) — jen na písma, nejdéle QUICK_MAX s. */
const QUICK_SHOW = 0.35
const QUICK_MAX = 1.4
const QUIET_FADE = 0.45
/** Stránka pod oponou se ukáže tolik s před odletem (první vykreslení mimo trhlinu). */
const WARM_S = 0.45
/** Čas příběhu, ve kterém je logo hotové a mřížka pryč. */
const T_FINISHED = T_LAND + 1.2
/** Trhlina podkladu (s po T_SPLIT): prasklina, roztažení; tvar okraje. */
const TEAR_CRACK = [0.06, 0.2] as const
const TEAR_OPEN = [0.16, 0.78] as const
const TEAR_E = cubicBezier(...EASE.inOut)
const TEAR_LINE = tornLine(20121, 38, 1.1)

type Phase = "off" | "run" | "mask"

/** Lenis vzniká často až po efektu opony — chvíli se na něj počká (jako engine). */
const whenLenis = (fn: (lenis: LenisLike) => void) => {
  let left = 100
  const timer = setInterval(() => {
    const lenis = findLenis()
    if (lenis) {
      clearInterval(timer)
      fn(lenis)
    } else if (--left <= 0) clearInterval(timer)
  }, 30)
  return () => clearInterval(timer)
}

export default function Preloader() {
  const { setGate } = useGate()
  const siteReduced = useSiteReducedMotion()
  const { heavy } = usePerformance()
  const [phase, setPhase] = useState<Phase>("off")
  const [active, setActive] = useState(false)

  const overlayRef = useRef<HTMLDivElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const done = useRef(false)
  const options = useRef({ siteReduced, heavy })
  options.current = { siteReduced, heavy }

  // Nárok na bránu — dřív než LoadProvider stihne svůj efekt (potomek jde první).
  useEffect(() => claimGate(), [])

  // Zapnutí: obejít, nebo vzít obrazovku, zastavit scroll a pustit scénu.
  useEffect(() => {
    const html = document.documentElement
    let bypass = false
    try {
      bypass = new URLSearchParams(window.location.search).has(BYPASS_PARAM) || isEditSurfaceFrame()
    } catch {
      bypass = false
    }
    if (bypass) {
      done.current = true
      html.removeAttribute(PRELOAD_ATTR)
      setGate("go")
      return undefined
    }
    if (!html.hasAttribute(PRELOAD_ATTR)) html.setAttribute(PRELOAD_ATTR, "1")
    // e-shop a účet po obnovení zůstanou, kde byly (SmoothScroll.keepScrollOnLoad)
    const keep = keepScrollOnLoad()
    if (!keep) scrollToTop()
    const stopWaiting = whenLenis((lenis) => {
      if (!keep && typeof lenis.scrollTo === "function") lenis.scrollTo(0, { immediate: true, force: true })
      lenis.stop()
    })
    setPhase("run")
    setActive(true)
    return stopWaiting
    // Jednou na mount: opona je událost načtení dokumentu, ne stav.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Hodiny a scéna.
  useEffect(() => {
    if (!active) return undefined
    const overlay = overlayRef.current
    const backdrop = backdropRef.current
    const frame = frameRef.current
    const svg = svgRef.current
    if (!overlay || !backdrop || !frame || !svg) return undefined
    const halves = {
      top: backdrop.querySelector<HTMLElement>("[data-half='top']"),
      bottom: backdrop.querySelector<HTMLElement>("[data-half='bottom']"),
    }

    const html = document.documentElement
    const page = document.querySelector<HTMLElement>(TARGET)
    // Celý příběh jen poprvé v okně; další obnovení (F5) jen krátké logo a
    // prolnutí (4. 12. 2026, testeři: „pořád čekám na úvod"). Krátká verze
    // (`quick`) na `load` nečeká — dřív na něj čekala s nehybným logem až
    // 6,5 s a opona vypadala zamrzle.
    const still = options.current.siteReduced || prefersReducedMotion()
    const quick = !still && seenThisSession()
    const reduced = still || quick
    const scene = buildScene(svg, { lite: !options.current.heavy })

    // Rozměry: obal opony (100lvh) a rámeček značky (velikost ze SCSS).
    let W = 0
    let H = 0
    let home: Placement = { x: 0, y: 0, s: 1 }
    const measure = () => {
      const o = overlay.getBoundingClientRect()
      const f = frame.getBoundingClientRect()
      W = o.width
      H = o.height
      svg.setAttribute("viewBox", `0 0 ${W.toFixed(1)} ${H.toFixed(1)}`)
      home = { x: f.left - o.left, y: f.top - o.top, s: f.width / 256 }
    }
    measure()
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null
    ro?.observe(overlay)
    ro?.observe(frame)

    // Je stránka hotová? `load` (obrázky nad ohybem) a písma.
    let loaded = document.readyState === "complete"
    let fontsReady = !document.fonts || document.fonts.status === "loaded"
    const onLoad = () => {
      loaded = true
    }
    window.addEventListener("load", onLoad)
    document.fonts?.ready.then(
      () => {
        fontsReady = true
      },
      () => {
        fontsReady = true
      },
    )

    let grounded = false
    let logoEl: HTMLElement | null = null
    let leaveAt = -1 // s: kdy začal odlet (nebo prolnutí u tlumeného pohybu)
    let dock: { from: Placement; to: Placement | null } | null = null
    // opona = pruh „smooth" společných hodin (motion/ticker): 60 / 120 fps podle stroje
    let loop: TickHandle | null = null
    let finished = false

    const ground = () => {
      if (grounded) return
      grounded = true
      html.setAttribute(REVEAL_ATTR, "1")
      if (page) page.style.opacity = "1"
      setGate("ground")
    }

    const showLogo = (animate: boolean) => {
      const el = logoEl
      if (!el) return
      logoEl = null
      if (animate && !prefersReducedMotion()) {
        el.style.transition = `opacity ${LOGO_REVEAL}s linear`
        window.setTimeout(() => {
          el.style.transition = ""
        }, LOGO_REVEAL * 1000 + 60)
      }
      el.style.opacity = ""
    }

    /* Odkaz s kotvou (`/#aktivity` odjinud): opona na začátku odrolovala
       nahoru, prohlížeč už na kotvu znovu neskočí — skočit sami. */
    const toHash = () => {
      let id = ""
      try {
        id = decodeURIComponent(window.location.hash.slice(1))
      } catch {
        return
      }
      const el = id ? document.getElementById(id) : null
      if (!el) return
      const margin = Number.parseFloat(window.getComputedStyle(el).scrollMarginTop) || 0
      const y = anchorStopY(el) ?? Math.max(0, el.getBoundingClientRect().top + window.scrollY - margin)
      const lenis = findLenis()
      if (lenis && typeof lenis.scrollTo === "function") lenis.scrollTo(y, { immediate: true, force: true })
      else window.scrollTo(0, y)
    }

    const release = () => {
      if (done.current) return
      done.current = true
      toHash()
      ground()
      setGate("go")
      html.removeAttribute(PRELOAD_ATTR)
      html.removeAttribute(REVEAL_ATTR)
      if (page) page.style.opacity = ""
      window.setTimeout(() => findLenis()?.start(), 900)
    }

    const finish = () => {
      if (finished) return
      finished = true
      try {
        sessionStorage.setItem(SEEN_KEY, "1")
      } catch {
        /* soukromé okno bez úložiště — opona se prostě přehraje znovu */
      }
      loop?.stop()
      release()
      showLogo(false)
      setPhase("off")
      setActive(false)
    }

    /** Kam letět: logo v hlavičce, když je vidět; jinak null = jen prolnout. */
    const measureTarget = (): Placement | null => {
      const el = document.querySelector<HTMLElement>(LOGO_SELECTOR)
      if (!el) return null
      const r = el.getBoundingClientRect()
      const o = overlay.getBoundingClientRect()
      const cs = window.getComputedStyle(el)
      const inView = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < H && r.right > 0 && r.left < W
      if (!inView || cs.visibility === "hidden" || cs.display === "none") return null
      // fom-lockup.svg: rám 256 značky sedí v jeho viewBoxu na (LOCKUP.x, LOCKUP.y)
      const s = r.height / LOCKUP.h
      logoEl = el
      el.style.opacity = "0"
      return { x: r.left - o.left + LOCKUP.x * s, y: r.top - o.top + LOCKUP.y * s, s }
    }

    const ready = (tw: number) => (loaded && fontsReady) || tw >= MAX_HOLD

    /* Zahřátí: stránka se pod (ještě krycí) oponou ukáže dřív, než se list
       roztrhne. Prohlížeč ji tak vykreslí — první rastr celé obrazovky, na
       grafice stovky ms — ve chvíli, kdy logo stojí, ne v prvních snímcích
       trhliny (tam se dřív zasekl). Odlet čeká aspoň WARM_S po zahřátí. */
    let warmAt = -1
    const warm = (tw: number) => {
      if (warmAt >= 0) return
      warmAt = tw
      overlay.dataset.warm = ""
      if (page) page.style.opacity = "1"
      // shadery glitche filmů (hero) taky teď, ne při prvním glitchi po odhalení
      warmGlitch()
    }
    const warmed = (tw: number) => warmAt >= 0 && tw - warmAt >= WARM_S

    /* Zvuky příběhu (jen se zapnutým zvukem a když prohlížeč už smí hrát —
       po dřívější interakci s webem; při úplně první návštěvě je opona tichá).
       Čas = čas příběhu `t` (při držení stojí na T_SPLIT). */
    sfx.restore()
    // Zvuk zapnutý, ale prohlížeč po obnovení čeká na gesto: nápověda
    // „klikni pro zvuk". Klik kamkoli kontext probudí a zbytek příběhu zní.
    const offSound = sfx.onState((st) => {
      if (st === "wait") overlay.dataset.sound = "wait"
      else delete overlay.dataset.sound
    })
    const cues: [number, () => void][] = [
      [0.12, () => sfx.slap(0.45, -0.2)], // F
      [S.launch.t0, () => sfx.hop(0.75, -0.3)],
      [S.obounce.t0, () => sfx.hop(0.6, -0.1)],
      [S.ride.t0, () => sfx.tape("lay", 0)], // sloupec M
      [S.rail.t0, () => sfx.hop(0.45, 0.15)],
      [S.kick.t0, () => sfx.hop(0.5, 0.25)],
      [S.bal.t0, () => sfx.hop(0.4, 0.35)],
      [S.stick.t0, () => sfx.slap(0.9, 0)], // dopad do „o"
      [S.rest.t0 + 0.15, () => sfx.glitch("echo")],
      [T_SPLIT + TEAR_CRACK[0], () => sfx.tape("rip")], // trhlina podkladu
      [T_SPLIT + TEAR_OPEN[0], () => sfx.whoosh(1, DOCK_D, 0.18)], // let do hlavičky
    ]
    let heard = -1
    const hear = (t: number) => {
      if (t <= heard) return
      for (const [at, play] of cues) if (at > heard && at <= t) play()
      heard = t
    }

    let early = false
    const t0 = performance.now()
    const tick = (now: number) => {
      const tw = (now - t0) / 1000

      if (reduced) {
        // Hotové logo, chvíli stojí, pak se celá opona prolne.
        if (quick ? fontsReady || tw >= QUICK_MAX : ready(tw)) warm(tw)
        const go =
          warmed(tw) && (quick ? tw >= QUICK_SHOW && (fontsReady || tw >= QUICK_MAX) : tw >= QUIET_SHOW && ready(tw))
        if (leaveAt < 0 && go) {
          leaveAt = tw
          setPhase("mask")
          ground()
          // hero nastupuje už během prolnutí, ne až po něm (prázdná stránka)
          if (quick) setGate("go")
        }
        const k = leaveAt < 0 ? 0 : clamp((tw - leaveAt) / QUIET_FADE)
        // krátká verze: míček v „o" žije (poskočí) jako u čekání v příběhu
        scene.draw({ t: T_FINISHED, stage: home, home, dockK: quick ? 0 : 1, idle: quick ? tw : -1 })
        overlay.style.opacity = (1 - k).toFixed(3)
        if (leaveAt >= 0 && k >= 1) {
          finish()
          return false
        }
        return true
      }

      // Příběh, pak (je-li stránka hotová) odlet; do té doby držení konečného stavu.
      let t = tw
      let idle = -1
      if (leaveAt < 0 && tw >= T_SPLIT) {
        idle = tw - T_SPLIT
        // zahřát v klidové chvíli (míček v „o" zrovna neposkakuje) — případné zaškobrtnutí není vidět
        if (ready(tw) && (idleQuiet(idle) || tw >= MAX_HOLD)) warm(tw)
        if (ready(tw) && (warmed(tw) || tw >= MAX_HOLD + WARM_S) && (idleQuiet(idle) || tw >= MAX_HOLD)) {
          leaveAt = tw
          idle = -1
          dock = { from: { ...home }, to: measureTarget() }
          setPhase("mask")
        }
        t = T_SPLIT
      } else if (leaveAt >= 0) {
        t = T_SPLIT + (tw - leaveAt)
      }

      let stage = home
      let dockK = 0
      if (dock) {
        if (dock.to) {
          const k = DOCK_E(seg(t, T_SPLIT, T_SPLIT + DOCK_D))
          const arcY = -34 * Math.sin(Math.PI * clamp(k)) // lehké nadzvednutí cestou nahoru
          stage = {
            x: lerp(dock.from.x, dock.to.x, k),
            y: lerp(dock.from.y, dock.to.y, k) + arcY,
            s: lerp(dock.from.s, dock.to.s, k),
          }
          dockK = clamp(k)
        } else {
          stage = dock.from
        }
      }

      scene.draw({ t, stage, home, dockK, idle })
      hear(t)

      const fade = dock ? FADE_E(seg(t, T_SPLIT + FADE_FROM, T_SPLIT + FADE_TO)) : 0
      // Podklad se neprolne, ale roztrhne: nejdřív prasklina (list se
      // zachvěje), pak horní půlka odletí nahoru a dolní spadne — pod ním
      // stojí hero. Stejná trhlina jako přechod hero → čísla.
      if (dock) {
        const crack = seg(t, T_SPLIT + TEAR_CRACK[0], T_SPLIT + TEAR_CRACK[1])
        const open = TEAR_E(seg(t, T_SPLIT + TEAR_OPEN[0], T_SPLIT + TEAR_OPEN[1]))
        const shake = crack > 0 && crack < 1 ? Math.sin(crack * Math.PI * 6) * (1 - crack) * 3 : 0
        // Vlákna na hraně jen od prasknutí (jinak by v klidu šev prosvítal).
        backdrop.style.setProperty("--fringe", crack.toFixed(3))
        if (halves.top) {
          halves.top.style.transform = `translate3d(${shake.toFixed(2)}px, ${(-open * 64 - crack * 0.4).toFixed(2)}%, 0) rotate(${(-open * 4).toFixed(2)}deg)`
        }
        if (halves.bottom) {
          halves.bottom.style.transform = `translate3d(${(-shake).toFixed(2)}px, ${(open * 64 + crack * 0.4).toFixed(2)}%, 0) rotate(${(open * 2.5).toFixed(2)}deg)`
        }
      }
      // logo v hlavičce není vidět (zajetá hlavička): značka se jen prolne s podkladem
      if (dock && !dock.to) svg.style.opacity = (1 - fade).toFixed(3)

      if (dock && t >= T_SPLIT + FADE_FROM) ground()
      // Hero začne nastupovat, jakmile se list rozjede — ne až po doletu loga,
      // jinak by trhlina odhalila prázdnou stránku.
      if (dock && !early && t >= T_SPLIT + TEAR_OPEN[0]) {
        early = true
        ground()
        setGate("go")
      }
      if (dock && t >= T_SPLIT + DOCK_D) {
        release()
        showLogo(true)
      }
      if (dock && t >= T_DONE + LOGO_REVEAL) {
        finish()
        return false
      }
      return true
    }
    loop = clock(tick, { lane: "smooth" })

    // Pojistka: kdyby snímky nechodily (skrytá karta), opona stejně skončí.
    const giveUp = window.setTimeout(finish, (MAX_HOLD + DOCK_D + 1.5) * 1000)

    return () => {
      loop?.stop()
      offSound()
      window.clearTimeout(giveUp)
      window.removeEventListener("load", onLoad)
      ro?.disconnect()
      scene.destroy()
      showLogo(false)
      release()
    }
    // Jednou za běh opony; `setGate` je stabilní.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  return (
    <>
      {/* Do HTML, ne do hlavy skriptem: stránka má být schovaná od
          prvního snímku, dřív než doběhne JavaScript. */}
      <style data-valecms-motion="preload" dangerouslySetInnerHTML={{ __html: preloadCss(TARGET) }} />
      {phase !== "off" ? (
        <div ref={overlayRef} className={styles.overlay} data-valecms-preloader={phase} aria-hidden="true">
          <div ref={backdropRef} className={styles.backdrop}>
            {(["top", "bottom"] as const).map((side) => (
              <div key={side} className={styles.half} data-half={side}>
                <i className={styles.fringe} style={{ clipPath: tornHalf(TEAR_LINE, 50, side, side === "top" ? 0.7 : -0.7) }} />
                {/* horní list o kousek přes hranu: bez toho by šev v klidu prosvítal (antialiasing) */}
                <i className={styles.paper} style={{ clipPath: tornHalf(TEAR_LINE, 50, side, side === "top" ? 0.25 : 0) }} />
              </div>
            ))}
          </div>
          <div ref={frameRef} className={styles.frame} />
          <svg ref={svgRef} className={styles.scene} focusable="false" />
          <p className={styles.hint}>
            <i />
            Klikni pro zvuk
          </p>
        </div>
      ) : null}
    </>
  )
}
