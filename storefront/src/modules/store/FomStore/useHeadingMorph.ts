"use client"

/*
 * Přechod nadpisu z hera do výpisu — port `MORPH` z prototypu 04-eshop.
 *
 * „Merch, co vydrží" a odstavec pod ním žijí ve výpisu (skutečné h1). Při
 * načtení se transformací přesunou na hero (dva velké řádky + větší odstavec,
 * změřené z neviditelných „duchů" v heru) a scroll je zmenší zpátky na místo.
 * Řádek 2 a odstavec drží s řádkem 1; řádek 2 nejdřív odjede doprava, pak
 * nahoru vedle něj. Co leží nad filmem, má barvu papíru (`data-onhero`).
 *
 * Jen v rozvržení vedle sebe (hero přes celé okno, `--e-stack: 0`); na
 * telefonu a tabletu na výšku je nadpis prostě ve výpisu. Výšky z
 * `clientHeight` (ne `innerHeight` — lišta Safari).
 * Stav jde do DOM přes data-atributy a CSS proměnné, ne přes className —
 * překreslení výpisu (filtry) by ho jinak smazalo.
 */
import { useCallback, useEffect, useRef, type RefObject } from "react"

export type MorphRefs = {
  sheet: RefObject<HTMLDivElement | null>
  stage: RefObject<HTMLDivElement | null>
  heroCopy: RefObject<HTMLDivElement | null>
  g1: RefObject<HTMLElement | null>
  g2: RefObject<HTMLElement | null>
  gsub: RefObject<HTMLElement | null>
  ghost: RefObject<HTMLElement | null>
  h1: RefObject<HTMLElement | null>
  m1: RefObject<HTMLElement | null>
  m2: RefObject<HTMLElement | null>
  m3: RefObject<HTMLElement | null>
  shead: RefObject<HTMLElement | null>
  crumbs: RefObject<HTMLElement | null>
}

type Measured = { el: HTMLElement; nx: number; ny: number; gx: number; gy: number; s: number }

const clamp = (v: number) => Math.min(1, Math.max(0, v))
const ease = (t: number) => t * t * (3 - 2 * t)

const isStack = (sheet: HTMLElement | null) =>
  !sheet || getComputedStyle(sheet).getPropertyValue("--e-stack").trim() !== "0"

/**
 * Velikost duchů v heru (prototyp `sizeGhost`): řádky podle velikosti filmu,
 * odstavec zvětšený o `k` a stejně široký jako ten ve výpisu × k.
 */
export function sizeGhost(refs: MorphRefs, w: number, h: number) {
  const ghost = refs.ghost.current
  const gs = refs.gsub.current
  const sub = refs.m3.current
  if (!ghost || !gs || !sub) return
  const fs = Math.min(w * 0.118, h * 0.21, 210)
  ghost.style.setProperty("--hfs", fs.toFixed(1) + "px")
  // Zvětšený odstavec nesmí přes levé ~40 % filmu — vpravo je skákající postava
  // a písmena ESHOP (na 1920+ by jinak text ležel na botě).
  const k = Math.min(1.5, Math.max(1.15, (fs / 150) * 1.35), (w * 0.4) / (sub.offsetWidth || 1))
  const cs = getComputedStyle(sub)
  const size = parseFloat(cs.fontSize) || 16
  const lh = cs.lineHeight === "normal" ? 1.4 : parseFloat(cs.lineHeight) / size
  gs.textContent = sub.textContent
  gs.style.fontSize = `${size * k}px`
  gs.style.lineHeight = String(lh)
  gs.style.width = `${sub.offsetWidth * k}px`
  gs.style.setProperty("--gsm", `${fs * 0.18}px`)
  gs.dataset.k = String(k)
}

export function useHeadingMorph(refs: MorphRefs, reduced: boolean) {
  const state = useRef({ on: false, D: 1, p: 1, M: [] as Measured[], raf: 0 })

  const setLand = (v: number) => {
    refs.shead.current?.style.setProperty("--land", v.toFixed(3))
    refs.crumbs.current?.style.setProperty("--land", v.toFixed(3))
  }

  const update = useCallback(() => {
    const st = state.current
    const stage = refs.stage.current
    if (!st.on || !stage) return
    const p = clamp(window.scrollY / st.D)
    const e = reduced ? (p > 0.5 ? 1 : 0) : ease(p)
    st.p = p
    const sb = stage.getBoundingClientRect()
    const ex = ease(clamp(p / 0.55))
    const ey = ease(clamp((p - 0.3) / 0.7))
    const [a] = st.M
    if (!a) return
    const ax = a.gx + (a.nx - a.gx) * e
    const ay = a.gy + (a.ny - a.gy) * e
    const sa = a.s + (1 - a.s) * e
    st.M.forEach((m, i) => {
      const s = m.s + (1 - m.s) * e
      let x = m.gx + (m.nx - m.gx) * e
      let y = m.gy + (m.ny - m.gy) * e
      if (i) {
        const kx = i === 1 ? ex : e
        const ky = i === 1 ? ey : e
        const r = sa / a.s
        x = ax + (m.gx - a.gx) * r * (1 - kx) + (m.nx - a.nx) * sa * kx
        y = ay + (m.gy - a.gy) * r * (1 - ky) + (m.ny - a.ny) * sa * ky
      }
      m.el.style.transform =
        e >= 1 ? "none" : `translate(${(x - m.nx).toFixed(1)}px,${(y - m.ny).toFixed(1)}px) scale(${s.toFixed(4)})`
      const r = m.el.getBoundingClientRect()
      const cy = r.top + r.height * 0.5
      m.el.toggleAttribute("data-onhero", cy > sb.top && cy < sb.bottom - 4 && r.left < sb.right)
    })
    refs.heroCopy.current?.style.setProperty("--fade", Math.max(0, 1 - p * 3).toFixed(3))
    setLand(Math.pow(e, 3))
    refs.shead.current?.toggleAttribute("data-in", p > 0.92)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reduced])

  const measure = useCallback(() => {
    const st = state.current
    const els = [refs.m1.current, refs.m2.current, refs.m3.current]
    const ghosts = [refs.g1.current, refs.g2.current, refs.gsub.current]
    if (els.some((e) => !e) || ghosts.some((g) => !g)) return

    if (isStack(refs.sheet.current)) {
      st.on = false
      st.p = 1
      els.forEach((el) => {
        el!.style.transform = "none"
        el!.removeAttribute("data-onhero")
      })
      setLand(1)
      refs.shead.current?.setAttribute("data-in", "")
      return
    }

    els.forEach((el) => (el!.style.transform = "none"))
    const sy = window.scrollY
    const h1 = refs.h1.current
    const hfs = h1 ? parseFloat(getComputedStyle(h1).fontSize) : 1
    const gfs = refs.ghost.current ? parseFloat(getComputedStyle(refs.ghost.current).fontSize) : hfs
    const subK = Number(refs.gsub.current?.dataset.k) || 1.2
    st.M = els.map((el, i) => {
      const n = el!.getBoundingClientRect()
      const g = ghosts[i]!.getBoundingClientRect()
      return { el: el!, nx: n.left, ny: n.top + sy, gx: g.left, gy: g.top + sy, s: i === 2 ? subK : gfs / (hfs || 1) }
    })
    st.D = Math.max(200, st.M[0].ny - document.documentElement.clientHeight * 0.3)
    st.on = true
    update()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [update])

  useEffect(() => {
    const st = state.current
    const onScroll = () => {
      cancelAnimationFrame(st.raf)
      st.raf = requestAnimationFrame(update)
    }
    const onResize = () => requestAnimationFrame(measure)
    window.addEventListener("scroll", onScroll, { passive: true })
    window.addEventListener("resize", onResize)
    return () => {
      cancelAnimationFrame(st.raf)
      window.removeEventListener("scroll", onScroll)
      window.removeEventListener("resize", onResize)
    }
  }, [update, measure])

  /** Je nadpis ještě na heru? (prototyp: najetí na h1 rozpálí hero jen nahoře) */
  const onHero = useCallback(() => state.current.on && state.current.p < 0.08, [])

  return { measure, update, onHero }
}
