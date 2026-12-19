"use client"

import { motion, useMotionValue, useMotionValueEvent, useTransform } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import type { CSSProperties, ReactNode } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { cssLengthPx } from "@lib/util/css-length"
import { trackGeo, useDocProgress, viewportWidth } from "@/motion/scroll-geometry"
import { sfx } from "@/motion/sound/engine"

import { ChapterContext, type ChapterCtx, ChapterOffContext, HIDE_EVENT, type Tone, useHomeStage } from "./context"
import { GateMarks, useGate } from "./Gate"
import { INTRO_REST, PAN_DWELL, PAN_INTRO, panEase, panScale, panShift, usePanIn } from "./Pan"
import { usePasteIn } from "./Paste"
import { useTearIn } from "./Tear"
import s from "./style.module.scss"

/**
 * Kapitola úvodní stránky = jedna sekce + její předávka další.
 *
 * Režim `pin` (viz HomeStage):
 *
 *   [ sticky obal se sekcí ]   ← dojede spodní hranou na spodek okna
 *   [ rozpěrka: track + hold ] (nebo horní na lištu, je-li sekce nízká)
 *                                a stojí, dokud nepřejede rozpěrka
 *
 * Během `hold` se sekce zmenší a zmizí (jen transform + opacity) a přes ni
 * vyjede další kapitola — ta má záporný horní okraj stejný jako `hold`,
 * takže stránka se nijak neprodlouží. `track` (Aktivity) je úsek navíc před
 * odchodem, kdy svislý scroll posouvá řadu karet do strany.
 *
 * Mimo `pin` je to obyčejný obal; sekce se skládají jako dřív.
 *
 * Sekce uvnitř se přes `useChapter()` dozví, že je schovaná (`off`) —
 * smyčky a nekonečné animace pak stojí (CSS přes `[data-fom-off]`).
 */
/** Úsek scrollu navíc, kdy se kapitola s `exit="tear"` trhá (podíl výšky okna). */
const TEAR_VH = 0.7
export default function Chapter({
  tone,
  end = false,
  exit: exitStyle = "recede",
  enter = "slide",
  label,
  shot,
  navName,
  children,
}: {
  tone: Tone
  /** Poslední kapitola: nepředává, jen dojede (pod ní je patička). */
  end?: boolean
  /**
   * Odchod: `recede` = zmenší se a zmizí; `dim` = stojí a pohasne (před `gate`);
   * `tear` = stojí, další kapitola ji utrhne (viz `useTearIn`);
   * `stay` = stojí, další kapitola ji přetře štětcem (viz `usePasteIn`, tým);
   * `pan` = kamera přejede doprava, kapitola odjede doleva (viz `usePanIn`, aktivity);
   * `scroll` = žádná předávka: po vlastním úseku (`track`) prostě odjede
   * nahoru obyčejným scrollem a další jde hned pod ní (hero → aktivity, čísla → e-shop).
   */
  exit?: "recede" | "dim" | "tear" | "stay" | "pan" | "scroll"
  /**
   * Příchod: `slide` = vyjede zdola; `gate` = filmová clona (viz `useGate`);
   * `tear` = utrhne předchozí kapitolu a ukáže se pod ní (viz `useTearIn`);
   * `paste` = přetře předchozí štětcem a ukáže se v tazích (viz `usePasteIn`, čísla);
   * `pan` = přijede zprava vedle předchozí (viz `usePanIn`, tým);
   * `rise` = přijede obyčejným scrollem, pak chvíli stojí a dohrává nástup
   * podle `panIn` (aktivity: karty doskáčou).
   */
  enter?: "slide" | "gate" | "tear" | "paste" | "pan" | "rise"
  /** Klapka clony („02 · Tým"). */
  label?: string
  /** Název záběru v rámečku kazety (TapeFrame): „Čísla", „Tým" … */
  shot?: string
  /** Název v řadě kapitol u pravého kraje (ChapterRail): „Úvod", „Tým" … */
  navName?: string
  children: ReactNode
}) {
  const stage = useHomeStage()
  const wrapRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const spacerRef = useRef<HTMLDivElement>(null)
  const leadRef = useRef<HTMLDivElement>(null)

  const [h, setH] = useState(0)
  const [nav, setNav] = useState(0)
  const [bar, setBar] = useState(0)
  /** Vlastní úsek sekce (`setTrack`: takty čísel, nástup týmu, řada aktivit). */
  const [ownPx, setOwnPx] = useState(0)

  /* ── výška sekce a lišty ── */
  useEffect(() => {
    const inner = innerRef.current
    if (!inner) return
    const read = () => {
      setH(inner.offsetHeight)
      // výraz (max/min/vw), ne jen „72px" — spočítá prohlížeč (lib/util/css-length)
      setNav(cssLengthPx("--fom-nav"))
      // pevná spodní lišta dotazů; na tabletu naležato není (0)
      setBar(cssLengthPx("--fom-bar"))
    }
    read()
    const ro = new ResizeObserver(read)
    ro.observe(inner)
    return () => ro.disconnect()
  }, [])

  const vh = stage?.vh ?? 0
  const flow = exitStyle === "scroll"
  const hold = end || flow ? 0 : (stage?.hold ?? 0)
  /* Trhání má vlastní úsek scrollu před předávkou (sekce stojí, další ji trhá);
     vodorovná jízda krátké zastavení, ať se sekce dá dočíst. Přičítá se
     za vlastní úsek sekce. */
  const stagePin = !!stage?.pin
  /* Před vodorovnou jízdou i před přetřením (po vlastním úseku) chvíli stojí. */
  const rest = exitStyle === "pan" || (exitStyle === "stay" && ownPx > 0)
  const dwellK = exitStyle === "tear" ? TEAR_VH : rest ? PAN_DWELL : 0
  const dwellPx = stagePin && vh && dwellK ? Math.round((vh * dwellK) / 1.5) : 0
  const trackPx = ownPx + dwellPx
  /* `enter="rise"`: po zastavení ještě úsek, kdy sekce stojí a dohrává
     nástup (karty doskáčou, texty dojedou). Vlastní úsek (řada karet) začne
     až po něm — dřív se řada rozjela uprostřed skoků. */
  const introLen = stagePin && vh && enter === "rise" ? Math.round(vh * PAN_INTRO) : 0
  const pin = stagePin && h > 0 && vh > 0 && hold + trackPx + introLen > 0
  // Nízká sekce se zastaví uprostřed mezi hlavičkou a spodní lištou dotazů
  // (--fom-bar), vysoká spodní hranou na spodku okna.
  const room = vh - nav - bar
  const top = Math.round(h > 0 && h < room ? nav + (room - h) / 2 : Math.min(nav, vh - h))
  const edge = top + h
  const trackLen = Math.round(trackPx * 1.5) + introLen
  /** Délka vlastního úseku: bez úvodu příjezdu a bez zastavení před jízdou
      (to je až za ním — řada karet stojí na poslední, pak se jede). */
  const ownLen = trackLen - introLen - (rest ? Math.round(dwellPx * 1.5) : 0)

  /* ── průběh rozpěrky: 0 = sekce právě zastavila, 1 = odjela ── */
  // = useScroll({ target: spacer, offset: [start edge, end edge] }) bez měření ve snímku
  const scrollYProgress = useDocProgress(spacerRef, (g) => [g.top - edge, g.top + g.height - edge], [edge])
  const total = trackLen + hold
  /* `scroll`: odchod = cesta obalu z okna (spodní hrana od spodku okna po
     horní) — kvůli tónu scény, předávka sama žádná není. */
  const flowOut = useDocProgress(wrapRef, (g) => [g.top + g.height - g.vh, g.top + g.height], [])
  const holdExit = useTransform(scrollYProgress, (v) =>
    !pin || !hold ? 0 : Math.max(0, Math.min(1, (v * total - trackLen) / hold))
  )
  const flowExit = useTransform(flowOut, (v) => (stage?.pin ? Math.max(0, Math.min(1, v)) : 0))
  const exit = flow ? flowExit : holdExit
  const track = useTransform(scrollYProgress, (v) =>
    !pin || !ownLen ? 0 : Math.max(0, Math.min(1, (v * total - introLen) / ownLen))
  )

  /* ── odchod: zmenšit, posunout, zmizet ── */
  const scale = useMotionValue(1)
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const opacity = useMotionValue(1)
  /** `recede`: sklopení dozadu (stupně), jak přes ni jede další list. Bez ztmavnutí:
      `filter: brightness()` na celé sekci ji při každém snímku scrollu znovu rastroval. */
  const rotateX = useMotionValue(0)
  /** Průběh nástupu (`enter="pan"` / `"rise"`), jinak 1. */
  const panIn = useMotionValue(1)
  const apply = useCallback(
    (p: number) => {
      const inner = innerRef.current
      if (!pin) {
        scale.set(1)
        x.set(0)
        y.set(0)
        opacity.set(1)
        rotateX.set(0)
        if (inner) {
          delete inner.dataset.moving
          delete inner.dataset.gone
        }
        return
      }
      const e = p * p * (3 - 2 * p)
      if (exitStyle === "pan") {
        // Odjede doleva (kamera jede doprava), stejným průběhem jako příchozí.
        const e = panEase(p)
        x.set(-panShift(e, viewportWidth()))
        scale.set(panScale(e))
        y.set(0)
        opacity.set(1)
      } else if (exitStyle === "tear" || exitStyle === "stay" || exitStyle === "scroll") {
        // Stojí — další kapitola ji utrhne nebo se přes ni nalepí, sama se nehýbe.
        scale.set(1)
        y.set(0)
        opacity.set(1)
      } else if (exitStyle === "dim") {
        // Před clonou: sekce stojí a pohasne jako sál před filmem.
        scale.set(1 - 0.025 * e)
        y.set(0)
        opacity.set(1 - 0.82 * Math.min(1, e * 1.25))
      } else {
        // Nejdřív ustoupí (zmenší se, spodkem se sklopí dozadu pod přijíždějící
        // list a ztmavne v jeho stínu), teprve pak zmizí.
        const q = Math.max(0, Math.min(1, (p - 0.4) / 0.5))
        scale.set(1 - 0.12 * e)
        y.set(-0.03 * h * e)
        rotateX.set(-5 * e)
        opacity.set(1 - q * q * (3 - 2 * q))
      }
      if (exitStyle !== "recede") rotateX.set(0)
      if (inner) {
        const moving = p > 0 && p < 1
        if (moving !== (inner.dataset.moving !== undefined)) {
          if (moving) inner.dataset.moving = ""
          else delete inner.dataset.moving
        }
        // Utržená / přelepená sekce odjede sama s rozpěrkou (pod novou), neschovává se.
        if (p >= 0.999 && exitStyle !== "tear" && exitStyle !== "stay" && exitStyle !== "scroll") inner.dataset.gone = ""
        else delete inner.dataset.gone
      }
    },
    [pin, h, scale, x, y, opacity, rotateX, exitStyle]
  )
  useMotionValueEvent(exit, "change", apply)
  useEffect(() => apply(exit.get()), [apply, exit])

  /* ── horní hrana obsahu v okně, bez měření ve snímku ── */
  const pageY = usePageScrollY()
  const viewTop = useMotionValue(0)
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    let geo = { top: 0, height: 0, vh: 1 }
    const upd = () => {
      const sy = pageY.get()
      // pin: obsah je sticky na `top` uvnitř obalu; jinak leží na začátku obalu
      viewTop.set(pin ? Math.min(Math.max(top, geo.top - sy), geo.top + geo.height - h - sy) : geo.top - sy)
    }
    const offGeo = trackGeo(wrap, (g) => {
      geo = g
      upd()
    })
    const off = pageY.on("change", upd)
    return () => {
      off()
      offGeo()
    }
  }, [pin, top, h, pageY, viewTop])

  /* ── příjezd listu zdola (`enter="slide"`, e-shop přes aktivity) ──
     List jede nahoru mírně pootočený a posunutý (jako papír zasunutý rukou),
     cestou se srovná; nahoře dosedne — krátké plácnutí a zvuk. Jen v režimu
     `pin` (bez omezeného pohybu); píše `rotate` / `translate` (skládají se
     s transformací obalu). */
  const slideOn = !!stage?.pin && enter === "slide"
  useEffect(() => {
    const wrap = wrapRef.current
    const inner = innerRef.current
    const prev = wrap?.previousElementSibling
    if (!slideOn || !wrap || !inner || !prev) return
    /** Předchozí průběh (−1 = první měření: nic nehrát). Plácnutí je „nabité",
     *  dokud list znovu nesjede pod 0,9. */
    let lastK = -1
    let armed = false
    /* Poloha listu bez měření ve snímku: `viewTop` ze sdílené geometrie. */
    let vw = document.documentElement.clientWidth
    const paint = () => {
      const vhNow = vh || 1
      const t = viewTop.get()
      const k = Math.max(0, Math.min(1, (vhNow - t) / Math.max(1, vhNow - nav)))
      const e = k * k * (3 - 2 * k)
      const r = 1 - e
      inner.style.rotate = r > 0.002 ? `${(-2.4 * r).toFixed(3)}deg` : ""
      inner.style.translate = r > 0.002 ? `${(vw * 0.035 * r).toFixed(1)}px 0` : ""
      if (lastK < 0) armed = k < 0.9
      else if (lastK <= 0.04 && k > 0.04) sfx.whoosh(1, 0.9, 0.2)
      if (k < 0.9) armed = true
      if (lastK >= 0 && k >= 0.995 && armed) {
        armed = false
        inner.animate(
          [{ translate: "0 0" }, { translate: "0 7px" }, { translate: "0 -2px" }, { translate: "0 0" }],
          { duration: 380, easing: "ease-out", composite: "add" }
        )
        sfx.slap(1.25)
      }
      lastK = k
    }
    const onResize = () => {
      vw = document.documentElement.clientWidth
    }
    window.addEventListener("resize", onResize)
    paint()
    const off = viewTop.on("change", paint)
    return () => {
      off()
      window.removeEventListener("resize", onResize)
      inner.style.rotate = ""
      inner.style.translate = ""
    }
  }, [slideOn, nav, vh, viewTop])

  /* ── příchod clonou (jen `enter="gate"`) ── */
  const gate = useGate({
    on: pin && enter === "gate",
    wrapRef,
    innerRef,
    top,
    vh,
    h,
  })

  /* ── příchod utržením předchozí (jen `enter="tear"`) ── */
  useTearIn({
    on: pin && enter === "tear",
    wrapRef,
    innerRef,
    top,
    vh,
    hold: stage?.hold ?? 0,
    track,
  })

  /* ── příchod nalepením přes předchozí (jen `enter="paste"`) ── */
  usePasteIn({ on: pin && enter === "paste", wrapRef, innerRef, top, vh })

  /* ── příjezd zprava vedle předchozí (jen `enter="pan"`) ── */
  usePanIn({
    on: pin && enter === "pan",
    wrapRef,
    innerRef,
    leadRef,
    top,
    x,
    scale,
    progress: panIn,
    stagePan: stage?.pan,
  })

  /* ── nástup po obyčejném příjezdu (jen `enter="rise"`) ──
     Stejné časování, jako když sekce přijížděla zprava: poslední kus příjezdu
     (délka `hold`) a pak úvod, kdy stojí — hlavička dojede s příjezdem, karty
     skáčou do stojící sekce. Konec úvodu je klid (INTRO_REST). */
  const lead = stage?.hold ?? 0
  const riseP = useDocProgress(
    spacerRef,
    (g) => [g.top - edge - lead, g.top - edge + introLen * (1 - INTRO_REST)],
    [edge, lead, introLen]
  )
  const riseOn = pin && enter === "rise"
  useEffect(() => {
    if (!riseOn) return
    const put = (v: number) => panIn.set(Math.max(0, Math.min(1, v)))
    put(riseP.get())
    const off = riseP.on("change", put)
    return () => {
      off()
      panIn.set(1)
    }
  }, [riseOn, riseP, panIn])

  /* ── schovaná / mimo obraz → `off` ── */
  const [off, setOff] = useState(false)
  const offRef = useRef(false)
  const inViewRef = useRef(true)
  /** Obsah schovaný předávkou (ještě nepřetřený, nebo přetřený další) — viz `setHidden`. */
  const hiddenRef = useRef(false)
  const idleRef = useRef(0)
  /** Prvky s nekonečnou CSS animací, které kapitola pozastavila (`data-fom-paused`). */
  const pausedRef = useRef<Element[]>([])
  const sync = useCallback(() => {
    const now = !inViewRef.current || hiddenRef.current || exit.get() >= 0.97
    if (now === offRef.current) return
    offRef.current = now
    setOff(now)
    const wrap = wrapRef.current
    if (!wrap) return
    // Pauza přepočítá styly celé sekce (stovky prvků) — ať to nepadne do
    // snímku scrollu, počká na volnou chvíli. Rozběhnutí hned: sekce je vidět.
    const ric = window.requestIdleCallback
    if (idleRef.current && window.cancelIdleCallback) window.cancelIdleCallback(idleRef.current)
    idleRef.current = 0
    /* Pozastavit jen prvky, které nekonečnou animaci mají (pár desítek), ne celý
       podstrom — přepnutí atributu přepočítá styly jen jim. CSS vlastní
       přepínání (hover, `.isLive`) dál funguje: Web Animations API se nevolá. */
    const pause = () => {
      wrap.dataset.fomOff = ""
      const els = new Set<Element>()
      for (const a of wrap.getAnimations({ subtree: true })) {
        const fx = a.effect as KeyframeEffect | null
        if (!fx?.target || fx.getTiming().iterations !== Infinity) continue
        if (typeof CSSAnimation !== "undefined" && !(a instanceof CSSAnimation)) continue
        els.add(fx.target)
      }
      els.forEach((el) => el.setAttribute("data-fom-paused", ""))
      pausedRef.current = Array.from(els)
    }
    if (!now) {
      delete wrap.dataset.fomOff
      pausedRef.current.forEach((el) => el.removeAttribute("data-fom-paused"))
      pausedRef.current = []
    } else if (ric) {
      idleRef.current = ric(
        () => {
          idleRef.current = 0
          if (offRef.current) pause()
        },
        { timeout: 400 }
      )
    } else pause()
  }, [exit])
  useEffect(
    () => () => {
      if (idleRef.current && window.cancelIdleCallback) window.cancelIdleCallback(idleRef.current)
    },
    []
  )
  useMotionValueEvent(exit, "change", sync)
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const io = new IntersectionObserver(
      ([e]) => {
        inViewRef.current = e?.isIntersecting ?? true
        sync()
      },
      { rootMargin: "120px 0px" }
    )
    io.observe(wrap)
    // Schovaná sekce stojí, i když geometricky leží v okně (pod hero, než se přetře).
    const onHide = (e: Event) => {
      if (e.target !== innerRef.current) return
      hiddenRef.current = innerRef.current?.style.visibility === "hidden"
      sync()
    }
    // Předávka mohla obsah schovat dřív, než se tenhle efekt přihlásil.
    hiddenRef.current = innerRef.current?.style.visibility === "hidden"
    sync()
    wrap.addEventListener(HIDE_EVENT, onHide)
    return () => {
      io.disconnect()
      wrap.removeEventListener(HIDE_EVENT, onHide)
    }
  }, [sync])

  /* ── registrace kvůli tónu scény ── */
  const register = stage?.register
  useEffect(() => {
    const el = wrapRef.current
    if (!el || !register) return
    return register({ el, tone, exit })
  }, [register, tone, exit])

  /* ── vodorovný úsek ── */
  /** `scrollY`, kdy je vlastní úsek na `f` (0–1); NaN mimo režim pin. */
  const trackY = useCallback(
    (f: number) => {
      const sp = spacerRef.current
      if (!sp || !ownLen) return NaN
      const start = sp.getBoundingClientRect().top + window.scrollY - edge + introLen
      return Math.round(start + Math.max(0, Math.min(1, f)) * ownLen)
    },
    [ownLen, introLen, edge]
  )
  const seekTrack = useCallback(
    (f: number, immediate = false) => {
      const y = trackY(f)
      if (!Number.isFinite(y)) return
      scrollWithLenis(y, { immediate, offset: 0, duration: 0.9 })
    },
    [trackY]
  )
  const setTrack = useCallback((px: number) => setOwnPx(Math.max(0, Math.round(px))), [])

  const ctx = useMemo<ChapterCtx>(
    () => ({ offRef, track, trackOn: pin && ownLen > 0, setTrack, seekTrack, trackY, panIn, viewTop, innerRef }),
    [track, pin, ownLen, setTrack, seekTrack, trackY, panIn, viewTop]
  )

  const style = {
    "--top": `${top}px`,
    "--track": `${trackLen}px`,
    "--intro": `${introLen}px`,
    "--own": `${Math.max(0, ownLen)}px`,
  } as CSSProperties

  return (
    <ChapterContext.Provider value={ctx}>
      <ChapterOffContext.Provider value={off}>
      <div
        ref={wrapRef}
        className={s.chapter}
        data-pin={pin || undefined}
        data-end={end || undefined}
        data-flow={flow || undefined}
        data-tone={tone}
        data-gate={enter === "gate" || undefined}
        data-tear={enter === "tear" || undefined}
        data-paste-in={enter === "paste" || undefined}
        data-pan-in={enter === "pan" || undefined}
        data-shot={shot}
        data-nav={navName}
        style={style}
      >
        <motion.div
          ref={innerRef}
          className={s.inner}
          style={{
            scale,
            x,
            y,
            opacity,
            rotateX,
            ...(exitStyle === "recede" ? { transformPerspective: 1400 } : {}),
          }}
        >
          {children}
          {enter === "gate" && pin ? <GateMarks refs={gate} label={label} /> : null}
        </motion.div>
        {enter === "pan" && pin ? <div ref={leadRef} aria-hidden="true" /> : null}
        <div ref={spacerRef} className={s.spacer} aria-hidden="true" />
      </div>
      </ChapterOffContext.Provider>
    </ChapterContext.Provider>
  )
}
