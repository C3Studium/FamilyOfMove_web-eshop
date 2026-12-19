"use client"

import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react"

import { type BgClasses, drawBg, drawType, type Grid, type Rect } from "./engine/draw"
import { drawFx, type Ripple } from "./engine/fx"
import { type Block, createLoopEngine } from "./engine/runner"
import { computeLayout, type Layout, type LayoutMode, REF_W } from "./layout"
import { cssLengthPx } from "@lib/util/css-length"

/**
 * Rozložení bloků podle šířky plochy.
 *
 * První vykreslení (server i hydratace) = referenční desktop 1440 px ve `vw`
 * — na počítači sedí hned. Po připojení se změří skutečná šířka a režim
 * (`--blog-mode: stack | sky` z CSS, JS breakpointy neopakuje) a spočítá se
 * přesné rozložení v px. Změna šířky se dopočítá s krátkým zpožděním
 * (prototyp: 150 ms), výška okna se neřeší vůbec (lišta Safari).
 */
export function useNewsLayout(stageRef: RefObject<HTMLElement | null>, counts: number[]) {
  const key = counts.join(",")
  const [state, setState] = useState<{ layout: Layout; ref: boolean }>(() => ({
    layout: computeLayout(REF_W, counts, "sky"),
    ref: true,
  }))
  const last = useRef<{ W: number; mode: LayoutMode | null; edge: number; key: string }>({ W: 0, mode: null, edge: 0, key: "" })

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const measure = () => {
      const W = stage.clientWidth
      const css = getComputedStyle(stage)
      const edge = parseFloat(css.getPropertyValue("--blog-edge")) || 0
      const mode: LayoutMode = css.getPropertyValue("--blog-mode").trim() === "sky" ? "sky" : "stack"
      const L = last.current
      if (Math.abs(W - L.W) < 2 && mode === L.mode && edge === L.edge && key === L.key) return
      last.current = { W, mode, edge, key }
      setState({ layout: computeLayout(W, key ? key.split(",").map(Number) : [], mode, edge), ref: false })
    }
    measure()
    let t = 0
    const ro = new ResizeObserver(() => {
      window.clearTimeout(t)
      t = window.setTimeout(measure, 150)
    })
    ro.observe(stage)
    return () => {
      ro.disconnect()
      window.clearTimeout(t)
    }
  }, [stageRef, key])

  return state
}

/**
 * Dorovnání textu do bloku (prototyp, konec `layout()`): nejdřív zmizí
 * výtah, pak se po pixelu zmenšuje nadpis — nikdy se neusekne uprostřed
 * řádku. Píše jen `--fit-fs` na nadpis a `display` na výtah, tedy nic, co
 * drží React.
 */
export function fitCards(stage: HTMLElement) {
  stage.querySelectorAll<HTMLElement>("[data-card]").forEach((c) => {
    const wide = c.dataset.kind === "wide"
    const box = (c.querySelector<HTMLElement>("[data-txt]") || c) as HTMLElement
    const t = c.querySelector<HTMLElement>("[data-title]")
    const ex = c.querySelector<HTMLElement>("[data-ex]")
    if (!t) return
    t.style.removeProperty("--fit-fs")
    if (ex) ex.style.display = ""
    const kids = Array.from(c.children) as HTMLElement[]
    const over = () =>
      wide
        ? box.scrollHeight > box.clientHeight + 1
        : kids.some((ch) => !ch.hasAttribute("data-img") && ch.offsetTop + ch.offsetHeight > c.clientHeight - 2)
    let fs = parseFloat(getComputedStyle(t).fontSize) || 20
    let n = 0
    if (over() && ex && getComputedStyle(ex).display !== "none") ex.style.display = "none"
    while (over() && fs > 13 && n++ < 40) {
      fs -= 1
      t.style.setProperty("--fit-fs", `${fs}px`)
    }
  })
}

const px = (v: string) => parseFloat(v) || 0

export type EngineRefs = {
  stage: RefObject<HTMLDivElement | null>
  sections: RefObject<(HTMLElement | null)[]>
  bgs: RefObject<(SVGSVGElement | null)[]>
  words: RefObject<(HTMLElement | null)[]>
  type: RefObject<SVGSVGElement | null>
  wsvg: RefObject<SVGSVGElement | null>
  ov: RefObject<SVGSVGElement | null>
  fx: RefObject<HTMLCanvasElement | null>
  vh: RefObject<HTMLDivElement | null>
}

/**
 * Kulisa a traceur (port `boot()` + `tick()` z prototypu).
 *
 * - `full` (výkonný stroj, bez omezení pohybu, po preloaderu): hřiště
 *   v pozadí, písmo přes stránku, světlo po mřížce na plátně, traceur
 *   s úvodním během přes nadpis. Smyčka běží jen v záběru a na viditelné
 *   kartě.
 * - jinak: hřiště a písmo jednou, bez SMIL pohybu, bez plátna a míčku;
 *   nadpis zůstává v DOM (CSS ho nechá vyjet, při omezení pohybu stojí).
 */
export function useBlockEngine(
  refs: EngineRefs,
  opts: {
    layout: Layout
    ready: boolean
    full: boolean
    word: string
    labels: [string, string]
    footer: string
    tricks: Record<string, string>
    bgCls: BgClasses
    cls: { lbl: string; tw: string }
    onRun: (on: boolean) => void
  }
) {
  const optsRef = useRef(opts)
  optsRef.current = opts
  const { layout, ready, full } = opts

  useEffect(() => {
    if (!ready) return
    const stage = refs.stage.current
    const typeSvg = refs.type.current
    const wsvg = refs.wsvg.current
    const ov = refs.ov.current
    if (!stage || !typeSvg || !wsvg || !ov) return
    const O = optsRef.current
    const mobile = layout.mode === "stack"
    const k = layout.k
    let cancelled = false
    let raf = 0
    let engine: ReturnType<typeof createLoopEngine> | null = null
    let io: IntersectionObserver | null = null
    const RIP: Ripple[] = []
    const reduce = !full

    const onVis = () => kick()
    let visible = true
    let running = false
    let lastF = 0
    let clock = 0
    let tick: (now: number) => void = () => {}
    const kick = () => {
      if (running || cancelled || !visible || document.hidden) return
      running = true
      lastF = performance.now()
      raf = requestAnimationFrame(tick)
    }

    const boot = () => {
      if (cancelled) return
      fitCards(stage)
      const sections = (refs.sections.current || []).filter(Boolean) as HTMLElement[]
      const bgs = refs.bgs.current || []
      const pr = stage.getBoundingClientRect()
      const grids: { el: HTMLElement; grid: Grid | null }[] = sections.map((sec, si) => {
        const svg = bgs[si]
        if (!svg) return { el: sec, grid: null }
        const grid = drawBg(svg, {
          W: sec.offsetWidth,
          H: sec.offsetHeight,
          si,
          mobile,
          pad: layout.pad,
          k,
          reduce,
          labels: O.labels,
          footer: O.footer,
          cls: O.bgCls,
        })
        return { el: sec, grid }
      })
      const cardEls = Array.from(stage.querySelectorAll<HTMLElement>("[data-card]"))
      cardEls.forEach((c) => (c.style.translate = ""))
      const rects: Rect[] = cardEls.map((c) => {
        const r = c.getBoundingClientRect()
        return [r.left - pr.left, r.top - pr.top, r.width, r.height]
      })
      const vh = refs.vh.current?.offsetHeight || document.documentElement.clientHeight
      const TYPE = drawType(typeSvg, {
        W: stage.offsetWidth,
        H: stage.offsetHeight,
        vh,
        mobile,
        k,
        cards: rects,
        word: O.word,
        reduce,
        cls: O.bgCls,
      })
      const depth = sections.map((sec, si) =>
        Array.from(bgs[si]?.querySelectorAll<SVGGElement>("[data-depth]") || []).map((g) => ({ g, d: Number(g.dataset.depth), sec }))
      ).flat()

      if (!full) {
        O.onRun(false)
        return
      }

      const root = getComputedStyle(document.documentElement)
      const nav = cssLengthPx("--fom-nav", 60)
      const bottom = px(root.getPropertyValue("--nav-bottom-clearance"))
      const view = () => {
        const r = stage.getBoundingClientRect()
        return { top: -r.top + nav, bot: -r.top + vh - bottom }
      }
      const blocks: Block[] = cardEls.map((el, i) => {
        const [x, y, w, h] = rects[i]
        return { el, x, y, w, h, cx: x + w / 2, dy: 0, vy: 0 }
      })
      const wordEls = (refs.words.current || []).filter(Boolean) as HTMLElement[]
      O.onRun(true)
      engine = createLoopEngine({
        stage,
        ov,
        wsvg,
        blocks,
        words: wordEls.map((el) => ({ el, text: O.word })),
        k,
        mobile,
        reduce: false,
        view,
        ripple: (x, y, a) => RIP.push({ x, y, t: performance.now() / 1000, a }),
        tricks: O.tricks,
        cls: O.cls,
      })
      engine.draw(0)
      const fx = refs.fx.current
      const g = fx?.getContext("2d") || null

      tick = (now: number) => {
        if (cancelled || !visible || document.hidden) {
          running = false
          return
        }
        const dt = Math.min(0.05, (now - lastF) / 1000)
        lastF = now
        if (fx && g) drawFx(fx, g, grids, stage, RIP, now / 1000, mobile)
        clock += dt
        engine?.draw(clock)
        const sr = stage.getBoundingClientRect()
        const center = -sr.top + vh * 0.5
        TYPE.forEach((t) => {
          const d = (center - Number(t.dataset.y)) * 0.18 * Number(t.dataset.drift)
          t.setAttribute("transform", `translate(${d.toFixed(1)} 0)`)
        })
        const tops = new Map<HTMLElement, number>()
        depth.forEach(({ g: grp, d, sec }) => {
          let top = tops.get(sec)
          if (top === undefined) {
            top = sec.getBoundingClientRect().top
            tops.set(sec, top)
          }
          grp.setAttribute("transform", `translate(0,${(-top * d).toFixed(1)})`)
        })
        raf = requestAnimationFrame(tick)
      }

      io = new IntersectionObserver((entries) => {
        visible = entries.some((e) => e.isIntersecting)
        kick()
      })
      io.observe(stage)
      document.addEventListener("visibilitychange", onVis)
      kick()
    }

    // Anton musí být načtený, než se měří písmena (prototyp: fonts.ready, nejdéle 1,5 s).
    const fonts = document.fonts?.ready
    const wait = fonts ? Promise.race([fonts, new Promise((r) => setTimeout(r, 1500))]) : Promise.resolve()
    wait.then(() => requestAnimationFrame(boot))

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      io?.disconnect()
      document.removeEventListener("visibilitychange", onVis)
      if (engine) {
        engine.destroy()
        optsRef.current.onRun(false)
      }
      const fx = refs.fx.current
      fx?.getContext("2d")?.clearRect(0, 0, fx.width, fx.height)
    }
    // refs jsou stálé; optsRef nese texty bez restartu
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, ready, full])
}
