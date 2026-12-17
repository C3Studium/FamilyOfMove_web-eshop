"use client"

/**
 * Klid: slabší počítač, na který deset vteřin nikdo nesáhl, přestane hýbat ozdobami.
 *
 * Prohlížeč drží vrstvy a vyrovnávací paměti grafiky, dokud se na stránce cokoli
 * hýbe — stačí běžící pás textu. Na úvodní stránce to dělá ~500 MB proti ~320 MB
 * v klidu (Edge, integrovaná grafika, 17. 12. 2026), a k tomu procesor nikdy
 * neusne. Notebook s 8 GB to potřebuje jinde.
 *
 * Nekonečné CSS animace se jen pozastaví (pokračují, kde přestaly), časovače
 * (záběry hero, recenze, pás log) se ptají `useAtRest` / `onRest`. Pohyb myši,
 * scroll, klávesa nebo dotyk všechno hned probudí. Režim `high` a dotyková
 * zařízení klid nemají.
 */
import { useSyncExternalStore } from "react"

import { getFx, onFx } from "./core"

const REST_MS = 10_000
const MARK = "data-fx-still"
const INPUT = ["pointermove", "pointerdown", "wheel", "scroll", "keydown", "touchstart", "focusin"] as const

let rest = false
let started = false
let last = 0
let timer = 0
let marked: Element[] = []
const listeners = new Set<() => void>()

/** Značí se jen prvky, kterým něco běží (jednotky) — plošný selektor by při probuzení přepočítal celou stránku. */
function freeze() {
  if (!document.getElementById("fx-rest")) {
    const st = document.createElement("style")
    st.id = "fx-rest"
    st.textContent = `[${MARK}],[${MARK}]::before,[${MARK}]::after{animation-play-state:paused!important}`
    document.head.append(st)
  }
  const els = new Set<Element>()
  for (const a of document.getAnimations()) {
    const fx = a.effect as KeyframeEffect | null
    if (a instanceof CSSAnimation && a.playState === "running" && fx?.target && fx.getTiming().iterations === Infinity) els.add(fx.target)
  }
  marked = Array.from(els)
  marked.forEach((el) => el.setAttribute(MARK, ""))
}

function set(v: boolean) {
  if (v === rest) return
  rest = v
  if (v) freeze()
  else {
    marked.forEach((el) => el.removeAttribute(MARK))
    marked = []
  }
  listeners.forEach((fn) => fn())
}

const allowed = () => getFx().mode !== "high" && !matchMedia("(hover: none) and (pointer: coarse)").matches

function check() {
  timer = 0
  const left = last + REST_MS - performance.now()
  if (left > 50) timer = window.setTimeout(check, left)
  else if (allowed() && typeof CSSAnimation !== "undefined") set(true)
}

/** Jen čas a nejvýš jeden časovač: volá se při každém pohybu myši. */
function input() {
  last = performance.now()
  if (rest) set(false)
  if (!timer) timer = window.setTimeout(check, REST_MS)
}

function start() {
  if (started || typeof window === "undefined") return
  started = true
  INPUT.forEach((ev) => window.addEventListener(ev, input, { passive: true, capture: true }))
  // přepnutí na plnou verzi za běhu klid zruší, snížení ho začne počítat
  onFx(input)
  input()
}

export function onRest(fn: () => void) {
  start()
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export const atRest = () => rest

/** `true`, když stránka odpočívá — časovače ozdob mají stát. */
export const useAtRest = () => useSyncExternalStore(onRest, atRest, () => false)
