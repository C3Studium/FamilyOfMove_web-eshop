"use client"

import { motion, useMotionValue, useScroll, useSpring, useTransform, type MotionValue } from "framer-motion"
import type { CSSProperties, ReactNode } from "react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import StreetScene from "@modules/street-scene"
import { SCENE_WORDS } from "@modules/street-scene/words"
import { useDocProgress } from "@/motion/scroll-geometry"
import { SPRING } from "@/motion/tokens"

import { type ChapterEntry, StageContext, type StageCtx } from "./context"
import ChapterRail from "./ChapterRail"
import TapeFrame from "./TapeFrame"
import s from "./style.module.scss"

/**
 * Úvodní stránka jako jeden celek.
 *
 * Sekce (kapitoly) se na konci přišpendlí (`position: sticky`), ustoupí
 * (zmenší se a zmizí) a přes ně vyjede další. Mezi nimi je vidět scéna
 * v pozadí — živá pouliční scéna (StreetScene, jako u produktu) v plné síle:
 * kamera se scrollem pomalu projíždí ulicí a přibližuje se (na pružině),
 * myš ji naklání.
 * Tmavé kapitoly = soumrak: pod čáry se podloží tmavá plocha a čáry se
 * obrátí do světla (filtr), plynule podle odchodu sekce.
 *
 * Jen desktop / tablet na šířku (stejná podmínka jako koláže sekcí) a bez
 * omezení pohybu. Telefon: sekce pod sebou jako dřív, scéna se vůbec
 * nestahuje.
 */

/** = `h(sm)` — od tabletu na šířku, ne telefon na šířku. */
const PIN_QUERY = "(min-width: 900px) and (orientation: landscape) and (min-height: 521px)"

/** Podržení jedné předávky: kolik scrollu (podíl výšky okna) trvá odchod sekce. */
const HOLD = 0.8

const smooth = (a: number, b: number, v: number) => {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

export default function HomeStage({ children }: { children: ReactNode }) {
  const reduced = useSiteReducedMotion()
  const rootRef = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  const [vh, setVh] = useState(0)
  const pin = wide && !reduced && vh > 0

  useEffect(() => {
    const mq = window.matchMedia(PIN_QUERY)
    const sync = () => {
      setWide(mq.matches)
      // clientHeight, ne innerHeight: na desktopu stejné, a do režimu `pin`
      // se telefon (lišta Safari) nedostane.
      setVh(document.documentElement.clientHeight)
    }
    sync()
    mq.addEventListener("change", sync)
    window.addEventListener("resize", sync)
    return () => {
      mq.removeEventListener("change", sync)
      window.removeEventListener("resize", sync)
    }
  }, [])

  const hold = Math.round(vh * HOLD)

  /* ── tón scény: poslední kapitola, která už odchází, míchá svůj tón s další ── */
  const dark = useMotionValue(0)
  const pan = useMotionValue(0)
  const entries = useRef(new Set<ChapterEntry>())
  const [epoch, setEpoch] = useState(0)

  const register = useCallback((entry: ChapterEntry) => {
    entries.current.add(entry)
    setEpoch((n) => n + 1)
    return () => {
      entries.current.delete(entry)
      setEpoch((n) => n + 1)
    }
  }, [])

  useEffect(() => {
    const list = Array.from(entries.current).sort((a, b) =>
      a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    )
    if (!list.length) return
    const isDark = () => document.documentElement.dataset.theme === "dark"
    const val = (t: ChapterEntry["tone"]) => (t === "dark" || (t === "auto" && isDark()) ? 1 : 0)
    const update = () => {
      let d = val(list[0].tone)
      for (let i = 0; i < list.length; i++) {
        const p = list[i].exit.get()
        if (p <= 0) break
        const a = val(list[i].tone)
        const b = val(list[i + 1]?.tone ?? list[i].tone)
        d = a + (b - a) * smooth(0.25, 0.75, p)
      }
      dark.set(d)
    }
    update()
    const offs = list.map((e) => e.exit.on("change", update))
    // přepnutí vzhledu mění kapitoly s tónem "auto"
    const mo = new MutationObserver(update)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })
    return () => {
      offs.forEach((off) => off())
      mo.disconnect()
    }
  }, [epoch, dark])

  const ctx = useMemo<StageCtx>(() => ({ pin, hold, vh, register, pan }), [pin, hold, vh, register, pan])

  return (
    <StageContext.Provider value={ctx}>
      <div
        ref={rootRef}
        data-fom-page="home"
        className={s.stage}
        data-pin={pin || undefined}
        style={{ "--hold": `${hold}px` } as CSSProperties}
      >
        {pin ? <SceneBackdrop rootRef={rootRef} dark={dark} pan={pan} /> : null}
        {pin ? <TapeFrame rootRef={rootRef} /> : null}
        {pin ? <ChapterRail rootRef={rootRef} /> : null}
        {children}
      </div>
    </StageContext.Provider>
  )
}

/* ─────────────────────────────────────────────────────────── scéna ── */

/** Scéna mezi kapitolami — tlumená, ať stránka dýchá (3. 12. 2026: 0,5 → 0,34; tmavý 0,3 → 0,2). */
const STAGE_OPACITY = { light: 0.34, dark: 0.2 }

function SceneBackdrop({
  rootRef,
  dark,
  pan,
}: {
  rootRef: React.RefObject<HTMLDivElement | null>
  dark: MotionValue<number>
  pan: MotionValue<number>
}) {
  // = useScroll({ target: root, offset: ["start start", "end end"] }) bez měření ve snímku
  const scrollYProgress = useDocProgress(rootRef, (g) => [g.top, g.top + g.height - g.vh], [])
  // Kamera jede s celou stránkou ulicí zprava doleva a pomalu se přibližuje
  // (posun + zvětšení celé vrstvy — jen kompozice, scéna se kvůli scrollu
  // nepřekresluje; 3D náklon zůstává myši). Pružina (SPRING.follow) bere
  // scrollu tvrdost, kamera dojíždí, nikdy necuká.
  const p = useSpring(scrollYProgress, SPRING.follow)
  // Vodorovná jízda kapitol (Pan.tsx) posune scénu doleva — pomaleji než
  // sekce (paralaxa: scéna je dál). Pružina ji dorovná.
  const panS = useSpring(pan, SPRING.follow)
  const x = useTransform([p, panS], ([a, b]: number[]) => `${(-3 - 4 * a - 6 * b).toFixed(3)}%`)
  // Nejdřív kamera klesá (čísla → tým), pak jede do strany a drží výšku.
  // Scéna sedí níž a vlevo (3. 12. 2026) — ulice pod obsahem, ne za nadpisy;
  // větší zvětšení, ať posun neodkryje okraj vrstvy.
  const y = useTransform(p, [0, 0.42, 1], ["6%", "10%", "9%"])
  const scale = useTransform(p, [0, 1], [1.24, 1.32])
  // Soumrak: čáry do světla, podklad do tmy. Filtr jen během prolnutí mezi
  // kapitolami; celá tmavá kapitola přepne scéně tokeny (`data-tone`) a kreslí
  // světlé čáry sama — filtr přes plátno by se jinak počítal každý snímek scény
  // i kamery (byla to polovina práce prohlížeče uprostřed stránky).
  const streetRef = useRef<HTMLDivElement>(null)
  const filter = useTransform(dark, (d) =>
    d < 0.002 || d > 0.998 ? "none" : `invert(${d.toFixed(2)}) hue-rotate(${Math.round(d * 180)}deg)`
  )
  useEffect(() => {
    const sync = (d: number) => {
      const tone = d > 0.998 ? "dark" : "light"
      const el = streetRef.current
      if (el && el.dataset.tone !== tone) el.dataset.tone = tone
    }
    sync(dark.get())
    return dark.on("change", sync)
  }, [dark])

  return (
    <div className={s.scene} aria-hidden="true">
      <motion.div className={s.dusk} style={{ opacity: dark }} />
      <motion.div ref={streetRef} data-tone="light" className={s.street} style={{ filter, x, y, scale }}>
        {/* Podklad, ne hlavní věc: efekty scény řídce (life 0,4), 24 snímků/s. */}
        <StreetScene words={SCENE_WORDS.domov} opacity={STAGE_OPACITY} life={0.4} />
      </motion.div>
    </div>
  )
}
