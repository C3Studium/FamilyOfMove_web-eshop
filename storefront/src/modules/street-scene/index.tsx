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
 *   · reduced-motion (nastavení webu) nebo `data-fx="reduced"` na `<html>`
 *     (dotyková / slabá zařízení) → jediný statický snímek, žádná smyčka,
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
import { useEffect, useRef } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { mayIdle, scrolling } from "@/motion/glitch"
import { getTier } from "@/motion/tier"
import { useFx } from "@/fx/react"

import { createStreetScene, type StreetSceneOptions } from "./engine"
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

const lowFx = () => document.documentElement.dataset.fx === "reduced"

export default function StreetScene({ disabled, className, drift, driftY, ...opts }: StreetSceneProps) {
  const ref = useRef<HTMLCanvasElement>(null)
  const reduced = useSiteReducedMotion()
  /* FX engine: high = plná scéna, default = lehčí (tier mid: méně efektů, DPR 1,25),
     lite = jeden statický snímek (`data-fx="reduced"` → setStill) — pozadí
     nikdy pod 24 snímků, raději obraz. */
  useFx("street-scene", { kind: "2d", weight: "heavy", hasPreset: true })
  const scene = useRef<ReturnType<typeof createStreetScene> | null>(null)
  const reducedRef = useRef(reduced)
  reducedRef.current = reduced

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
    const lowEnd = getTier() === "low" || matchMedia("(max-width: 860px)").matches
    const created = createStreetScene(cv, {
      gate: hierarchyGate,
      ...opts,
      seed,
      quality: q.get("park") === "lite" || lowEnd ? "lite" : opts.quality,
      still: reducedRef.current || lowFx(),
    })
    scene.current = created

    // Rozpočet efektů se může změnit za běhu (hlídač snímků).
    const mo = new MutationObserver(() => created.setStill(reducedRef.current || lowFx()))
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-fx"] })

    return () => {
      mo.disconnect()
      created.destroy()
      scene.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled, key])

  useEffect(() => {
    scene.current?.setStill(reduced || lowFx())
  }, [reduced])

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
