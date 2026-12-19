"use client"

import { animate, type AnimationPlaybackControls, useMotionValueEvent } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { type RefObject, useCallback, useLayoutEffect, useRef } from "react"

import { sfx } from "@/motion/sound/engine"

import { setHidden } from "./context"

/**
 * Příchod kapitoly přetřením štětcem (`<Chapter enter="paste">`, čísla přes
 * tým; předchozí kapitola má `exit="stay"` = jen stojí).
 *
 * Jeden pohyb: sedm širokých tahů štětcem (střídavě zleva a zprava) přejede
 * přes okno — kudy tah projde, tam stará stránka zmizí a je vidět nová
 * (a pod ní scéna HomeStage). Obě kapitoly dostanou stejnou masku:
 * nová = sjednocení tahů, stará = celá plocha bez tahů. Tah = obrázek
 * dvakrát širší než okno (polovina prázdná, polovina tah s roztřepeným
 * čelem), který se posouvá přes okno — čelo štětce jede, tělo tahu zůstává.
 *
 * Kapitola se přišpendlí ve chvíli, kdy předchozí dohraje svůj vlastní úsek
 * (`--track`, nástup týmu) a jen stojí (záporný horní okraj se dopočítá), takže se za scrollu nic nepřepočítává. Scroll jen
 * přepne stav (`data-paste` = `wait` / `on`); tahy jsou časovaná animace
 * (~1,1 s tam, ~0,6 s zpět), nemůže cukat po krocích kolečka. Po dotažení
 * maska zmizí a stará kapitola se schová.
 *
 * Kdo scrolluje dál, nečeká: čím dál za přetřením, tím rychlejší tahy
 * (`PASTE_MAX`×).
 *
 * Sekce si pak sama plácá své části (Proof/useProofBeats přes `pastedFor`).
 */

const ROWS = 7
const STEP = 95
const STROKE_MS = 420
const TOTAL = (ROWS - 1) * STEP + STROKE_MS
const BACK_MS = 600
/** Nejvyšší rychlost tahů a kolik oken za začátkem přetření jí dosáhnou. */
const PASTE_MAX = 3
const PASTE_FULL_VH = 0.9

/** Za kolik ms tahů je nová kapitola celá vidět. */
export const PASTE_LEAD = TOTAL

/** Kolik ms tahů už má kapitola za sebou (obal → ms). */
const painted = new WeakMap<Element, number>()

/**
 * Kolik ms tahů má kapitola s prvkem `el` za sebou: `Infinity` = kapitola se
 * nepřetírá (telefon, není předchozí), `-1` = ještě čeká.
 */
export function pastedFor(el: Element | null): number {
  const wrap = el?.closest<HTMLElement>("[data-paste]")
  if (!wrap) return Infinity
  if (wrap.dataset.paste !== "on") return -1
  return painted.get(wrap) ?? 0
}

/* ───────────────────────────────────────────── tahy štětcem ── */

const rng = (seed: number) => {
  let v = seed >>> 0 || 1
  return () => {
    v = (v * 16807) % 2147483647
    return v / 2147483647
  }
}
const f1 = (n: number) => n.toFixed(1)

/**
 * Tah ve viewBoxu 200 × 20: vlevo prázdno, od x≈96 tah. Čelo (x≈96–106)
 * je roztřepené (štětiny), horní a spodní hrana zubatá (suchý štětec).
 * Zprava doleva = zrcadlo.
 */
function strokeUri(seed: number, rtl: boolean) {
  const r = rng(seed)
  const top: string[] = []
  const bot: string[] = []
  for (let x = 106; x <= 204; x += 2) {
    top.push(`${f1(x)} ${f1(1.2 + (r() - 0.5) * 1.8)}`)
    bot.push(`${f1(x)} ${f1(18.8 + (r() - 0.5) * 1.8)}`)
  }
  // čelo: zuby štětin různé délky
  const front: string[] = []
  for (let y = 18; y >= 2; y -= 1.6) front.push(`${f1(96 + r() * 9)} ${f1(y)}`)
  const d = `M${top.join(" L")} L${bot.reverse().join(" L")} L${front.join(" L")} Z`
  const flip = rtl ? ` transform="matrix(-1 0 0 1 200 0)"` : ""
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 20" preserveAspectRatio="none"><path${flip} d="${d}" fill="#000"/></svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

const STROKES = Array.from({ length: ROWS }, (_, i) => strokeUri(9001 + i * 211, i % 2 === 1))
/** Výška řádku a jeho poloha (podíl výšky), řádky se překrývají. */
const ROW_H = 100 / ROWS + 7
const rowY = (i: number) => {
  const top = (i * 100) / ROWS - 3.5
  return (top / (100 - ROW_H)) * 100
}
const ease = (x: number) => 1 - Math.pow(1 - x, 2.4)

/** Polohy masek v čase `t` (ms od začátku tahů). */
function positions(t: number) {
  return STROKES.map((_, i) => {
    const k = ease(Math.max(0, Math.min(1, (t - i * STEP) / STROKE_MS)))
    // zleva: obraz 200 % široký, 0 % = tah mimo vpravo, 100 % = přes celé okno
    const x = i % 2 === 1 ? 100 - k * 100 : k * 100
    return `${f1(x)}% ${f1(rowY(i))}%`
  })
}

const SIZES = STROKES.map(() => `200% ${f1(ROW_H)}%`).join(", ")
const FULL = "linear-gradient(#000 0 0)"

function setMask(el: HTMLElement, t: number, invert: boolean) {
  const pos = positions(t)
  if (invert) {
    el.style.maskImage = [FULL, ...STROKES].join(", ")
    el.style.maskSize = `100% 100%, ${SIZES}`
    el.style.maskPosition = ["0 0", ...pos].join(", ")
    el.style.maskComposite = ["subtract", ...STROKES.map(() => "add")].join(", ")
  } else {
    el.style.maskImage = STROKES.join(", ")
    el.style.maskSize = SIZES
    el.style.maskPosition = pos.join(", ")
    el.style.maskComposite = ""
  }
  el.style.maskRepeat = "no-repeat"
}

function clearMask(el: HTMLElement) {
  el.style.maskImage = ""
  el.style.maskSize = ""
  el.style.maskPosition = ""
  el.style.maskComposite = ""
  el.style.maskRepeat = ""
}

/* ───────────────────────────────────────────── hook ── */

export function usePasteIn({
  on,
  wrapRef,
  innerRef,
  top,
  vh,
}: {
  on: boolean
  wrapRef: RefObject<HTMLDivElement | null>
  innerRef: RefObject<HTMLDivElement | null>
  /** Kde kapitola zastaví (px od horního okraje okna). */
  top: number
  vh: number
}) {
  const scrollY = usePageScrollY()
  /** Scroll, od kterého je kapitola přetřená (px dokumentu). */
  const fireAt = useRef(Infinity)
  /** Průběh tahů v ms (0 = nic, TOTAL = hotovo) a běžící animace. */
  const t = useRef(0)
  const tween = useRef<AnimationPlaybackControls | null>(null)

  const paint = useCallback(() => {
    const inner = innerRef.current
    const prevInner = wrapRef.current?.previousElementSibling?.firstElementChild as HTMLElement | null
    if (!inner || !prevInner) return
    const v = t.current
    if (wrapRef.current) painted.set(wrapRef.current, v)
    // setHidden: schovaná kapitola je `off` (Chapter) — její smyčky stojí
    if (v <= 0) {
      setHidden(inner, true)
      clearMask(inner)
      clearMask(prevInner)
      setHidden(prevInner, false)
    } else if (v >= TOTAL) {
      setHidden(inner, false)
      clearMask(inner)
      clearMask(prevInner)
      setHidden(prevInner, true)
    } else {
      setHidden(inner, false)
      setHidden(prevInner, false)
      setMask(inner, v, false)
      setMask(prevInner, v, true)
    }
  }, [innerRef, wrapRef])

  /** Dojede tahy k `to` (TOTAL = přetřít, 0 = zpět). */
  const run = useCallback(
    (to: number) => {
      tween.current?.stop()
      const from = t.current
      const dur = to > from ? to - from : ((from - to) / TOTAL) * BACK_MS
      if (!dur) {
        t.current = to
        paint()
        return
      }
      // animace framer-motion (jeho snímek), lineárně — tvar tahů dělá `ease` v positions
      tween.current = animate(from, to, {
        duration: dur / 1000,
        ease: "linear",
        onUpdate: (v) => {
          t.current = v
          paint()
        },
      })
    },
    [paint]
  )

  const set = useCallback(
    (sy: number) => {
      const wrap = wrapRef.current
      if (!wrap || !on || fireAt.current === Infinity) return
      const state = sy >= fireAt.current ? "on" : "wait"
      const past = vh > 0 ? Math.min(1, (sy - fireAt.current) / (vh * PASTE_FULL_VH)) : 0
      /** Jen zrychluje; nový tah začíná znovu od 1. */
      const hurry = () => {
        const c = tween.current
        if (state === "on" && c) c.speed = Math.max(c.speed, 1 + (PASTE_MAX - 1) * Math.max(0, past))
      }
      if (wrap.dataset.paste === state) return hurry()
      wrap.dataset.paste = state
      if (innerRef.current) innerRef.current.inert = state === "wait"
      if (sfx.on) {
        if (state === "on") sfx.brush(TOTAL / 1000)
        else sfx.whoosh(-1, BACK_MS / 1000, 0.12)
      }
      run(state === "on" ? TOTAL : 0)
      hurry()
    },
    [on, vh, wrapRef, innerRef, run]
  )

  useMotionValueEvent(scrollY, "change", set)

  useLayoutEffect(() => {
    const wrap = wrapRef.current
    const inner = innerRef.current
    const prev = wrap?.previousElementSibling as HTMLElement | null
    const stage = wrap?.parentElement
    if (!on || !wrap || !prev || !stage) return
    const prevInner = prev.firstElementChild as HTMLElement | null

    const measure = () => {
      const prevSpacer = prev.lastElementChild as HTMLElement | null
      const prevTop = parseFloat(getComputedStyle(prev).getPropertyValue("--top")) || 0
      const prevTrack = parseFloat(getComputedStyle(prev).getPropertyValue("--track")) || 0
      // Horní hrana `top`, když předchozí stojí na `prevTop` a její vlastní úsek skončil.
      const m = top - prevTop - (prevInner?.offsetHeight ?? 0) - ((prevSpacer?.offsetHeight ?? 0) - prevTrack)
      wrap.style.marginTop = `${m}px`
      const pinAt = wrap.getBoundingClientRect().top + window.scrollY - top
      fireAt.current = Math.max(0, pinAt) + Math.max(40, vh * 0.07)
      set(scrollY.get())
    }
    if (!wrap.dataset.paste) {
      wrap.dataset.paste = "wait"
      if (inner) inner.inert = true
      paint()
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(stage)
    return () => {
      ro.disconnect()
      tween.current?.stop()
      tween.current = null
      fireAt.current = Infinity
      t.current = 0
      wrap.style.marginTop = ""
      delete wrap.dataset.paste
      painted.delete(wrap)
      if (inner) {
        inner.inert = false
        setHidden(inner, false)
        clearMask(inner)
      }
      if (prevInner) {
        setHidden(prevInner, false)
        clearMask(prevInner)
      }
    }
  }, [on, top, vh, wrapRef, innerRef, scrollY, set, paint])
}
