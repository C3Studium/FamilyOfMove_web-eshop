"use client"

import { type RefObject, useEffect, useRef } from "react"

import { createStreetScene, type SceneWord, WORDS } from "@modules/street-scene"
import { jolt, mayIdle } from "@/motion/glitch"

import s from "./style.module.scss"

/**
 * Pozadí zdi čísel = pouliční scéna webu (modules/street-scene) jako jeden
 * statický snímek — stejný rukopis jako scéna mezi kapitolami, ale žádná
 * smyčka. Život dělá levně CSS a pár časovačů:
 *
 *   · zeď se pomalu nadechuje (CSS animace, jen transform),
 *   · myš ji o kousek posune — vrstvy každá jinak (`--mx`, `--my` na panelu),
 *   · občas glitch: pruh snímku uskočí do strany (kopie na druhém plátně),
 *     vzácně cukne velké slovo nebo celá zeď o pár pixelů.
 *
 * Glitche se ptají hierarchie webu (`mayIdle("dust")`): při scrollu, nad
 * prvkem pod myší ani během jiného glitche nic. Stojí, dokud zeď není
 * nakreslená (`data-on`) a když je sekce schovaná (`data-fom-off`).
 * Jen desktop (`on`), jinak se nic nemountuje.
 */

/** Slova scény na zdi: neopakují nadpisy sekce. */
const WALL_SWAP: Record<string, string> = {
  TRÉNINK: "PÍSEK",
  POHYB: "ČÍSLA",
  MERCH: "NOVINY",
  "DROP 01": "OD 2014",
  SKOK: "PARTA",
}
const WALL_WORDS: SceneWord[] = WORDS.map((w) => ({ ...w, s: WALL_SWAP[w.s] ?? w.s }))

const rnd = (a: number, b: number) => a + Math.random() * (b - a)

export default function WallScene({ on, panelRef }: { on: boolean; panelRef: RefObject<HTMLElement | null> }) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const cvRef = useRef<HTMLCanvasElement>(null)
  const glRef = useRef<HTMLCanvasElement>(null)

  /* ── snímek scény ── */
  useEffect(() => {
    const cv = cvRef.current
    if (!on || !cv) return
    const scene = createStreetScene(cv, {
      still: true,
      life: 0,
      words: WALL_WORDS,
      seed: 4242,
      yellowDim: 0.15,
      opacity: { light: 0.5, dark: 0.42 },
    })
    return () => scene.destroy()
  }, [on])

  /* ── myš: vrstvy se posunou každá jinak ── */
  useEffect(() => {
    const panel = panelRef.current
    if (!on || !panel) return
    let raf = 0
    let mx = 0
    let my = 0
    const push = () => {
      raf = 0
      panel.style.setProperty("--mx", mx.toFixed(3))
      panel.style.setProperty("--my", my.toFixed(3))
    }
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return
      const r = panel.getBoundingClientRect()
      mx = (e.clientX - r.left) / (r.width || 1) - 0.5
      my = (e.clientY - r.top) / (r.height || 1) - 0.5
      if (!raf) raf = requestAnimationFrame(push)
    }
    const leave = () => {
      mx = my = 0
      if (!raf) raf = requestAnimationFrame(push)
    }
    panel.addEventListener("pointermove", move, { passive: true })
    panel.addEventListener("pointerleave", leave)
    return () => {
      cancelAnimationFrame(raf)
      panel.removeEventListener("pointermove", move)
      panel.removeEventListener("pointerleave", leave)
      panel.style.removeProperty("--mx")
      panel.style.removeProperty("--my")
    }
  }, [on, panelRef])

  /* ── glitche ── */
  useEffect(() => {
    const wrap = wrapRef.current
    const cv = cvRef.current
    const gl = glRef.current
    if (!on || !wrap || !cv || !gl) return
    const g = gl.getContext("2d")
    if (!g) return
    let timer = 0
    let clear = 0

    const ready = () =>
      !document.hidden &&
      wrap.hasAttribute("data-on") &&
      !wrap.closest("[data-fom-off]") &&
      document.documentElement.dataset.fx !== "reduced"

    const slices = () => {
      if (gl.width !== cv.width || gl.height !== cv.height) {
        gl.width = cv.width
        gl.height = cv.height
      }
      const W = cv.width
      const H = cv.height
      if (!W || !H) return
      g.clearRect(0, 0, W, H)
      const n = 1 + ((Math.random() * 3) | 0)
      for (let i = 0; i < n; i++) {
        const h = Math.round(rnd(0.006, 0.045) * H)
        const y = Math.round(rnd(0.05, 0.95) * H)
        const dx = Math.round((Math.random() < 0.5 ? -1 : 1) * rnd(0.004, 0.018) * W)
        g.drawImage(cv, 0, y, W, h, dx, y, W, h)
        // tenká linka kyselé žluté na hraně pruhu
        if (Math.random() < 0.5) {
          g.fillStyle = "rgba(253, 242, 2, 0.35)"
          g.fillRect(0, y, W, Math.max(1, Math.round(h * 0.08)))
        }
      }
      gl.style.opacity = cv.style.opacity || "0.5"
      window.clearTimeout(clear)
      clear = window.setTimeout(() => g.clearRect(0, 0, gl.width, gl.height), rnd(80, 170))
    }

    const tick = () => {
      timer = window.setTimeout(tick, rnd(2400, 5600))
      if (!ready() || !mayIdle("dust")) return
      const roll = Math.random()
      if (roll < 0.62) slices()
      else if (roll < 0.84) {
        const word = wrap.parentElement?.querySelector('[data-bg="rise"]')
        if (word) jolt(word, "dust", { colour: true })
      } else {
        // celá zeď o pár pixelů (posun řádku)
        cv.animate(
          [
            { translate: "0 0" },
            { translate: `${rnd(2, 4).toFixed(1)}px 0`, offset: 0.2 },
            { translate: `${(-rnd(1, 3)).toFixed(1)}px 0`, offset: 0.55 },
            { translate: "0 0" },
          ],
          { duration: 160, easing: "steps(3, end)" }
        )
      }
    }
    timer = window.setTimeout(tick, 3000)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(clear)
    }
  }, [on])

  if (!on) return null
  return (
    <div ref={wrapRef} className={s.wallScene} data-bg="scan" aria-hidden="true">
      <canvas ref={cvRef} className={s.wallSceneCv} />
      <canvas ref={glRef} className={s.wallSceneGlitch} />
    </div>
  )
}
