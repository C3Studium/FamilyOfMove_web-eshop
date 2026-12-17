"use client"

/**
 * Pouliční scéna FoM — pozadí produktu, košíku, pokladny (a účtu).
 *
 * Použití:
 *
 *   import StreetScene from "@modules/street-scene"
 *   import { SCENE_WORDS } from "@modules/street-scene/words"
 *
 *   <StreetScene />                              // slova z prototypu produktu
 *   <StreetScene words={SCENE_WORDS.pokladna} /> // vlastní velká slova stránky
 *
 * Jedno plátno `position: fixed` přes celé okno se `z-index: -1` — kreslí se
 * pod obsahem stránky. Neprůhledné pozadí sekce ho zakryje (to je v pořádku
 * u patičky); stránky, kde má být vidět, nechávají pozadí průhledné a papír
 * dává `body`. Stačí jedna instance na stránku; mountuje ji stránka (nebo
 * layout), ne komponenty uvnitř.
 *
 * Šetrnost:
 *   · společné hodiny (motion/ticker): efekty 24 snímků/s, mezi nimi smyčka spí,
 *     náklon myší = CSS posun hotového plátna; DPR 1,5 jen na silném stroji,
 *   · klidová část scény je v mezipaměti, klid = žádné snímky,
 *   · okno O nás (`role="modal"`) pozadí pod sebou pozastaví — kreslí jen jedna scéna,
 *   · pod režimem high (slabý notebook) hotový obrázek scény ze souboru
 *     (./stills, 17. 12. 2026) — žádné plátno; telefon na výšku a scéna bez
 *     obrázku (O nás) jediný snímek na plátně, žádná smyčka (klient 13. 12. 2026),
 *   · `?park=off` scénu vypne, `?park=lite` vynutí lehký režim,
 *     `?seed=123` jiné rozestavění ulice.
 *
 * Klid (hierarchie glitchů, motion/glitch): glitche scény jsou nejnižší úroveň
 * („dust") a o každém rozhoduje `mayIdle` — při scrollu, po najetí na prvek
 * a během jiného glitche na stránce scéna mlčí. Čmáranice a zvýraznění čekají,
 * až se přestane scrollovat. `life` četnost dál ztlumí (pozadí pod textem 0.4).
 * `drift` (MotionValue −0.5…0.5) posouvá kameru — např. podle scrollu.
 */
import type { MotionValue } from "framer-motion"
import { useEffect, useMemo, useRef, useState } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { mayIdle, scrolling } from "@/motion/glitch"
import { getTier } from "@/motion/tier"
import { levelFor } from "@/fx/core"
import { useFx, useFxMode } from "@/fx/react"

import { createStreetScene, type StreetSceneOptions } from "./engine"
import SceneStill from "./SceneStill"
import { stillFor } from "./stills"
import s from "./style.module.scss"

export type StreetSceneProps = Omit<StreetSceneOptions, "still"> & {
  /** úplně vypnout (např. nastavení) */
  disabled?: boolean
  className?: string
  /** posun kamery do stran (a nahoru) — −0.5…0.5, typicky ze scrollu přes useSpring */
  drift?: MotionValue<number>
  driftY?: MotionValue<number>
}

/** Výchozí brána: glitch = „dust" v hierarchii webu, ostatní až po dojetí scrollu. */
const hierarchyGate = (kind: "glitch" | "fx" | "doodle") =>
  kind === "glitch" ? mayIdle("dust") : !scrolling()


/** Obrázek je na šířku; na výšku (telefon) se scéna skládá jinak a kreslí se. */
const WIDE = "(min-aspect-ratio: 5/4)"

/**
 * Živá scéna, nebo její obrázek. Obrázek pod `high` a při omezeném pohybu; když
 * se režim za běhu zvedne, zůstane, dokud se živá scéna nenakreslí, a prolne se.
 */
export default function StreetScene(props: StreetSceneProps) {
  const { disabled, className, words, items, seed, yellowDim, opacity } = props
  const reduced = useSiteReducedMotion()
  const { level } = useFx("street-scene", { kind: "2d", weight: "heavy" })
  const name = useMemo(() => stillFor({ words, items, seed, yellowDim }), [words, items, seed, yellowDim])
  /** null = server a první vykreslení: ještě nevíme, jaký je to stroj */
  const [wide, setWide] = useState<boolean | null>(null)
  const [broken, setBroken] = useState(false)
  const [drawn, setDrawn] = useState(false)
  useEffect(() => {
    const mq = matchMedia(WIDE)
    const sync = () => setWide(mq.matches)
    sync()
    mq.addEventListener("change", sync)
    return () => mq.removeEventListener("change", sync)
  }, [])

  const still = !!name && !broken && !!wide && (reduced || level === "fallback")
  const wasStill = useRef(false)
  if (still) wasStill.current = true
  useEffect(() => {
    if (still) setDrawn(false)
  }, [still])

  if (disabled || wide === null) return null
  return (
    <>
      {name && !broken && (still || (wasStill.current && !drawn)) ? (
        <SceneStill name={name} opacity={opacity} className={className} onError={() => setBroken(true)} />
      ) : null}
      {still ? null : <SceneCanvas {...props} onDrawn={() => setDrawn(true)} />}
    </>
  )
}

function SceneCanvas({ disabled, className, drift, driftY, ...opts }: StreetSceneProps) {
  const ref = useRef<HTMLCanvasElement>(null)
  const reduced = useSiteReducedMotion()
  /* FX engine: pozadí. high = živá scéna; pod high (slabý stroj, telefon) jeden
     snímek scény — „fotka pozadí" (klient 13. 12. 2026). Mění se i za běhu. */
  const photo = levelFor({ kind: "2d", weight: "heavy" }, useFxMode()) === "fallback"
  const scene = useRef<ReturnType<typeof createStreetScene> | null>(null)
  const stillRef = useRef(false)
  stillRef.current = reduced || photo

  // Předměty a síla se čtou při vzniku scény; změna = nová scéna. Slova a seed
  // se mění za běhu (setScene, prolnutí) — jedno plátno, žádné nové.
  const key = JSON.stringify([
    opts.items ?? null,
    opts.role ?? null,
    opts.quality ?? null,
    opts.life ?? null,
    opts.yellowDim ?? null,
    opts.opacity ?? null,
  ])

  useEffect(() => {
    const cv = ref.current
    if (!cv || disabled) return
    const q = new URLSearchParams(location.search)
    if (q.get("park") === "off") return
    const seed = Number(q.get("seed")) || opts.seed
    const lowEnd = getTier() !== "high" || matchMedia("(max-width: 860px)").matches
    const created = createStreetScene(cv, {
      gate: hierarchyGate,
      ...opts,
      seed,
      quality: q.get("park") === "lite" || lowEnd ? "lite" : opts.quality,
      still: stillRef.current,
    })
    scene.current = created

    return () => {
      created.destroy()
      scene.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled, key])

  useEffect(() => {
    scene.current?.setStill(reduced || photo)
  }, [reduced, photo])

  /* Jiná slova / ulice za běhu: prolnutí v témže plátně. */
  const sceneKey = JSON.stringify([opts.words ?? null, opts.seed ?? null])
  const firstScene = useRef(sceneKey)
  useEffect(() => {
    if (sceneKey === firstScene.current) return
    firstScene.current = sceneKey
    scene.current?.setScene({ words: opts.words, seed: opts.seed })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneKey])

  /* Posun kamery zvenku: jen zápis do enginu, žádné překreslení Reactu. */
  useEffect(() => {
    if (!drift && !driftY) return
    const push = () => scene.current?.drift(drift?.get() ?? 0, driftY?.get() ?? 0)
    push()
    const offs = [drift?.on("change", push), driftY?.on("change", push)]
    return () => offs.forEach((off) => off?.())
  }, [drift, driftY, key])

  return <canvas ref={ref} className={className ? `${s.cv} ${className}` : s.cv} aria-hidden="true" />
}

export { createStreetScene } from "./engine"
export type { StreetSceneOptions } from "./engine"
export { WORDS, ITEMS, type SceneWord, type SceneItem } from "./sceneData"
