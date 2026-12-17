"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { getLenis } from "@lib/helpers/lenis"
import { getFx, onFx } from "@/fx/core"
import { tick as clock } from "@/motion/ticker"
import { frame } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"

import styles from "./Cursor.module.scss"

/**
 * Kurzor Family of Move — varianta C „Lístek" (prototyp fom-kurzor, 4. 12. 2026).
 *
 * Tečka sedí přesně na ukazateli, za ní jede čmáranice fixem (otáčí se
 * s rychlostí pohybu) a o kousek dál visí na lepicí pásce utržený lístek.
 * Nad čímkoli klikatelným se čmáranice obtáhne žlutým zvýrazňovačem a lístek
 * naskočí se slovem („klik", „jdi!", u karet vlastní popisek). Lístek se houpe
 * jako kyvadlo podle vodorovné rychlosti — při tažení dvakrát víc.
 * Posuvník stránky je pruh malířské pásky s lístkem, který ukazuje, kolik je
 * odrolováno; jde chytit a táhnout, klik na pásku dojede na místo.
 *
 * ## Jak se poznává cíl
 *
 * 1. **Registr refů** (`useCursorRef`): komponenta si přes ref řekne o popisek
 *    nebo variantu. Registr je `Map` v `useRef` — žádný stav, žádné
 *    překreslení Reactu.
 * 2. **Atributy** pro serverové komponenty: `data-cursor="Popisek"`,
 *    `data-cursor-variant="label|link|drag|text|hide"`, `data-cursor="off"`.
 *    `drag` (pás aktivit) má přednost před odkazy uvnitř; když prvek nese
 *    `data-drag`, táhne se (lístek se houpe víc).
 * 3. **Sám od sebe**: odkazy, tlačítka, `[role=button|tab|…]`, `summary`,
 *    `label[for]`, prvky s `tabindex` a `onclick`. Pole pro psaní vrátí
 *    systémový textový kurzor.
 *
 * Výsledek hledání (i to, jestli cíl leží na žluté ploše) se pro každý prvek
 * zapamatuje (`WeakMap`); registrace a klik cache čistí.
 *
 * ## Výkon
 *
 * Jeden pasivní `pointermove` a `pointerover` na dokumentu. Pohyb píše jen
 * `transform` tří vrstev; smyčka je pruh „smooth" společných hodin
 * (motion/ticker) a usne, jakmile čmáranice, lístek i kyvadlo dojedou.
 * Posuvník poslouchá `useScroll` z framer-motion, žádná vlastní smyčka.
 * Všechny konstanty jsou „na snímek při 60 Hz" a přepočítávají se podle času
 * snímku, takže na 60 i 144 Hz se kurzor chová stejně.
 *
 * ## Slabší počítač (režim pod `high`)
 *
 * Tečku a čmáranici kreslí systémový kurzor (obrázek v styles/globals.scss,
 * `html[data-fom-pointer="system"]`): nezaostává, ani když stránka počítá.
 * Stránka hýbe jen lístkem, a jen když je vidět — pouhý pohyb myši nestojí nic.
 *
 * ## Kdy je vypnutý
 *
 * Dotyk / pero / zařízení bez `hover` (`(hover: hover) and (pointer: fine)`),
 * Studio (SiteChrome ho tam nemontuje). Systémový posuvník se schová jen
 * s ním (`html[data-fom-cursor]`). Při omezeném pohybu nic nedojíždí, nekývá
 * se ani netočí.
 */

export type CursorVariant = "link" | "label" | "drag" | "text" | "hide"

export type CursorSpec = {
  /** Vzhled nad prvkem; výchozí `link` (nebo `label`, když je popisek). */
  variant?: CursorVariant
  /** Slovo na lístku (Permanent Marker), např. „táhni ↔". */
  label?: string
}

type State = CursorVariant | "bar"
type Resolved = { variant: State; label: string; el?: Element; yellow: boolean }

/** Slova na lístku nad obyčejným odkazem / tlačítkem. */
const WORDS = ["jdi!", "klik", "skoč", "tudy"]

/** Doběh (podíl vzdálenosti za snímek při 60 Hz): čmáranice, lístek. */
const SCRIB_K = 0.32
const NOTE_K = 0.18
/** Kyvadlo lístku: tuhost, tlumení, max. výchylka (°). */
const SWING_K = 0.09
const SWING_DAMP = 0.86
const SWING_MAX = 38

/** Posuvník: okraj nahoře/dole a výška lístku (px). */
const BAR_PAD = 8
const THUMB_H = 40

type CursorRegistry = {
  register: (element: Element, spec: CursorSpec) => void
  unregister: (element: Element) => void
}

const CursorContext = createContext<CursorRegistry | null>(null)

const INTERACTIVE =
  'a[href], button, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="menuitem"], [role="option"], summary, label[for], select, [tabindex]:not([tabindex="-1"]), [onclick], [data-cursor]'
const TYPING =
  'input:not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]), textarea, [contenteditable=""], [contenteditable="true"]'

/** Leží prvek na žluté ploše? (první neprůhledné pozadí od prvku nahoru) */
function yellowAt(start: Element): boolean {
  const inner = start.querySelector('[class*="_bg__"], [class*="_pc__"]')
  for (let e: Element | null = inner ?? start; e && e !== document.body; e = e.parentElement) {
    const m = (getComputedStyle(e).backgroundColor.match(/[\d.]+/g) || []).map(Number)
    if (m.length < 3 || (m[3] !== undefined && m[3] < 0.5)) continue
    return m[0] > 215 && m[1] > 170 && m[2] < 90
  }
  return false
}

const SCRIBBLE = "M30 7c13-1 24 9 23 22-1 14-12 24-25 23C15 51 6 41 7 28 8 16 17 8 31 8c7 0 12 2 16 6"

export function CursorProvider({ children }: { children: React.ReactNode }) {
  const reduced = useSiteReducedMotion()
  const scrollY = usePageScrollY()

  const registry = useRef(new Map<Element, CursorSpec>())
  const cache = useRef(new WeakMap<Element, Resolved | null>())

  const rootRef = useRef<HTMLDivElement>(null)
  const dotRef = useRef<HTMLDivElement>(null)
  const scRef = useRef<HTMLDivElement>(null)
  const ntRef = useRef<HTMLDivElement>(null)
  const ppRef = useRef<HTMLDivElement>(null)
  const wordRef = useRef<HTMLSpanElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const pctRef = useRef<HTMLSpanElement>(null)
  const reducedRef = useRef(reduced)
  reducedRef.current = reduced

  const register = useCallback((element: Element, spec: CursorSpec) => {
    registry.current.set(element, spec)
    cache.current = new WeakMap()
  }, [])

  const unregister = useCallback((element: Element) => {
    registry.current.delete(element)
    cache.current = new WeakMap()
  }, [])

  const api = useMemo<CursorRegistry>(() => ({ register, unregister }), [register, unregister])

  useEffect(() => {
    const root = rootRef.current
    const dot = dotRef.current
    const sc = scRef.current
    const nt = ntRef.current
    const pp = ppRef.current
    const word = wordRef.current
    const bar = barRef.current
    const thumb = thumbRef.current
    const pct = pctRef.current
    if (!root || !dot || !sc || !nt || !pp || !word || !bar || !thumb || !pct) return

    const query = window.matchMedia("(hover: hover) and (pointer: fine)")
    const html = document.documentElement

    let enabled = false
    let visible = false
    let scrolledAt = -Infinity
    let down = false
    /** Ukazatel kreslí systém, stránka jen lístek (slabší počítač). */
    let system = false
    let current: Resolved | null = null
    /** Poslední pás na tažení — tažení může z pásu sjet, `data-drag` zůstává. */
    let dragEl: Element | null = null

    const m = { x: -100, y: -100 } // ukazatel
    const last = { x: -100, y: -100 }
    const v = { x: 0, y: 0 } // rychlost (px za snímek při 60 Hz)
    const s = { x: -100, y: -100 } // čmáranice
    const n = { x: -100, y: -100 } // lístek
    let swing = 0
    let swingV = 0
    let spin = 0

    /* ── co je pod ukazatelem ─────────────────────────────────────────── */
    const resolve = (start: Element | null): Resolved | null => {
      if (!start) return null
      const known = cache.current.get(start)
      if (known !== undefined) return known

      let result: Resolved | null = null
      if (start.closest("[data-cursor-bar]")) result = { variant: "bar", label: "", yellow: false }
      if (!result && registry.current.size) {
        for (let el: Element | null = start; el && el !== html; el = el.parentElement) {
          const spec = registry.current.get(el)
          if (spec) {
            const variant = spec.variant ?? (spec.label ? "label" : "link")
            result = { variant, label: spec.label ?? "", el, yellow: yellowAt(el) }
            break
          }
        }
      }
      if (!result && start.closest('[data-cursor="off"]')) result = { variant: "hide", label: "", yellow: false }
      if (!result && start.closest(TYPING)) result = { variant: "text", label: "", yellow: false }
      if (!result) {
        // Pás na tažení má přednost před odkazy, které v něm leží.
        const drag = start.closest('[data-cursor-variant="drag"]')
        if (drag) result = { variant: "drag", label: drag.getAttribute("data-cursor") || "táhni ↔", el: drag, yellow: false }
      }
      if (!result) {
        const target = start.closest(INTERACTIVE)
        if (target && !(target as HTMLButtonElement).disabled && target.getAttribute("aria-disabled") !== "true") {
          const attr = target.getAttribute("data-cursor") ?? ""
          const variant = (target.getAttribute("data-cursor-variant") as CursorVariant | null) ?? (attr ? "label" : "link")
          result = { variant, label: attr, el: target, yellow: yellowAt(target) }
        }
      }
      cache.current.set(start, result)
      return result
    }

    const pop = () => {
      if (reducedRef.current) return
      // čmáranici na slabším počítači kreslí systémový kurzor, tahle je schovaná
      if (!system) sc.querySelectorAll("path").forEach((p, i) =>
        p.animate([{ strokeDashoffset: 180 }, { strokeDashoffset: 0 }], {
          duration: 420 + i * 80,
          easing: "cubic-bezier(.5,0,.2,1)",
        })
      )
      pp.animate(
        [
          { transform: "rotate(-14deg) scale(.4)", opacity: 0 },
          { transform: "rotate(6deg) scale(1.06)", opacity: 1, offset: 0.6 },
          { transform: "none", opacity: 1 },
        ],
        { duration: 460, easing: "cubic-bezier(.2,.9,.3,1)" }
      )
    }

    const noteOn = (r: Resolved | null) => r?.variant === "link" || r?.variant === "label" || r?.variant === "drag"

    const apply = (next: Resolved | null) => {
      if (next === current) return
      const prev = current
      current = next
      const st = next ? next.variant : "idle"
      root.dataset.state = st
      if (next?.yellow) root.dataset.yellow = ""
      else delete root.dataset.yellow
      if (next?.variant === "drag") dragEl = next.el ?? null
      if (next && (st === "link" || st === "label" || st === "drag")) {
        const text = next.label || WORDS[(Math.random() * WORDS.length) | 0]
        if (word.textContent !== text) word.textContent = text
        if (prev?.variant !== st) pop()
        // lístek byl schovaný a stál: naskočí u ukazatele, ne tam, kde naposled zmizel
        if (system && !noteOn(prev)) {
          n.x = last.x = m.x
          n.y = last.y = m.y
          v.x = v.y = swing = swingV = 0
        }
      }
      if (!system || noteOn(next)) loop.wake()
    }

    /* ── smyčka (pruh „smooth") ───────────────────────────────────────── */
    const follow = (k: number, f: number) => 1 - Math.pow(1 - k, f)

    const tick = (_now: number, dtMs: number) => {
      const f = Math.min(2.5, Math.max(0.25, dtMs / (1000 / 60)))
      const still = reducedRef.current
      const dragging = !!dragEl && dragEl.hasAttribute("data-drag")

      // rychlost ukazatele, vyhlazená
      const kv = follow(0.35, f)
      v.x += ((m.x - last.x) / f - v.x) * kv
      v.y += ((m.y - last.y) / f - v.y) * kv
      last.x = m.x
      last.y = m.y

      if (still) {
        s.x = n.x = m.x
        s.y = n.y = m.y
        swing = swingV = 0
      } else {
        const ks = follow(SCRIB_K, f)
        const kn = follow(NOTE_K, f)
        s.x += (m.x - s.x) * ks
        s.y += (m.y - s.y) * ks
        n.x += (m.x - n.x) * kn
        n.y += (m.y - n.y) * kn
        // kyvadlo: vodorovná rychlost tlačí visící lístek
        const target = Math.max(-SWING_MAX, Math.min(SWING_MAX, -v.x * (dragging ? 3.2 : 1.6)))
        swingV = (swingV + (target - swing) * SWING_K * f) * Math.pow(SWING_DAMP, f)
        swing += swingV * f
        spin = (spin + Math.hypot(v.x, v.y) * 0.6 * f) % 360
      }

      if (!system) {
        dot.style.transform = `translate3d(${m.x}px,${m.y}px,0)`
        sc.style.transform = `translate3d(${s.x.toFixed(1)}px,${s.y.toFixed(1)}px,0) rotate(${spin.toFixed(1)}deg)`
      }
      nt.style.transform = `translate3d(${n.x.toFixed(1)}px,${n.y.toFixed(1)}px,0) rotate(${swing.toFixed(2)}deg)`
      root.toggleAttribute("data-dragging", dragging)

      const moving =
        dragging ||
        Math.abs(m.x - s.x) + Math.abs(m.y - s.y) > 0.2 ||
        Math.abs(m.x - n.x) + Math.abs(m.y - n.y) > 0.2 ||
        Math.abs(swing) + Math.abs(swingV) > 0.05 ||
        Math.abs(v.x) + Math.abs(v.y) > 0.05
      if (moving) return true
      v.x = v.y = swing = swingV = 0
      return false
    }
    const loop = clock(tick, { lane: "smooth", awake: false })

    const show = (on: boolean) => {
      if (visible === on) return
      visible = on
      root.dataset.visible = on ? "1" : "0"
    }

    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") {
        show(false)
        return
      }
      m.x = event.clientX
      m.y = event.clientY
      if (!visible) {
        // první pohyb: všechno naskočí rovnou na místo, ne od rohu
        s.x = n.x = last.x = m.x
        s.y = n.y = last.y = m.y
        v.x = v.y = swing = swingV = 0
        show(true)
      }
      if (!system || noteOn(current)) loop.wake()
    }
    const onOver = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return
      // Při scrollu stránka podjíždí pod stojící myší a událost chodí za každý
      // prvek; co pod ní zůstalo, zjistí `recheck` hned po dojetí.
      if (performance.now() - scrolledAt < 100) return
      apply(resolve(event.target as Element | null))
    }
    const forget = () => {
      cache.current = new WeakMap()
    }
    const recheck = () => {
      if (!visible) return
      apply(resolve(document.elementFromPoint(m.x, m.y)))
    }
    const onLeaveWindow = (event: MouseEvent) => {
      if (event.relatedTarget) return
      show(false)
    }
    const onDown = () => {
      down = true
      root.setAttribute("data-down", "1")
    }
    const onUp = () => {
      down = false
      root.removeAttribute("data-down")
    }
    // Po kliknutí se DOM často změní (dialog, přechod stránky) — spočítat znovu.
    const onClick = () => {
      forget()
      frame.read(recheck)
    }

    /* ── posuvník: pruh pásky s lístkem ───────────────────────────────── */
    let barMax = 1
    let barV = 0
    let lastY = window.scrollY
    let settle = 0
    let barDrag: { grab: number } | null = null
    // Výška okna jen při měření (ResizeObserver), ne při každém posunu:
    // čtení clientHeight po zápisu stylu ve snímku = vynucený přepočet.
    let viewH = html.clientHeight
    const travel = () => Math.max(1, viewH - THUMB_H - BAR_PAD * 2)
    const measure = () => {
      viewH = html.clientHeight
      barMax = Math.max(0, html.scrollHeight - viewH)
      bar.toggleAttribute("data-none", barMax < 4)
      paintBar(false)
    }
    let lastTilt = ""
    const setTilt = (deg: number) => {
      const v = `${deg.toFixed(1)}deg`
      if (v === lastTilt) return
      lastTilt = v
      thumb.style.setProperty("--tilt", v)
    }
    const paintBar = (moved = true) => {
      // z framer-motion, ne window.scrollY: čtení po zápisech ostatních
      // vynutilo přepočet stylů v každém snímku scrollu
      const y = scrollY.get()
      const p = barMax ? Math.max(0, Math.min(1, y / barMax)) : 0
      if (moved) barV += (y - lastY - barV) * 0.25
      lastY = y
      thumb.style.transform = `translate3d(0,${(BAR_PAD + p * travel()).toFixed(1)}px,0)`
      const tilt = reducedRef.current ? 0 : Math.max(-80, Math.min(80, barV)) * -0.25
      setTilt(tilt)
      const t = `${Math.round(p * 100)} %`
      if (pct.textContent !== t) {
        if (pct.firstChild) pct.firstChild.nodeValue = t
        else pct.textContent = t
      }
      // po zastavení se lístek srovná (přechod v CSS)
      window.clearTimeout(settle)
      if (moved) settle = window.setTimeout(() => {
        barV = 0
        setTilt(0)
      }, 140)
    }
    let recheckT = 0
    const offScroll = scrollY.on("change", () => {
      if (!enabled) return
      scrolledAt = performance.now()
      paintBar()
      // stránka odjela pod stojícím ukazatelem → po chvíli znovu zjistit cíl
      window.clearTimeout(recheckT)
      recheckT = window.setTimeout(() => frame.read(recheck), 120)
    })
    const ro = new ResizeObserver(() => frame.read(measure))
    const onResize = () => frame.read(measure)

    const scrollToY = (top: number, smooth: boolean) => {
      const lenis = getLenis()
      if (lenis) lenis.scrollTo(top, smooth ? { duration: 0.9 } : { immediate: true, force: true })
      else window.scrollTo({ top, behavior: smooth ? "smooth" : "instant" })
    }
    const onBarDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      const top = BAR_PAD + (barMax ? window.scrollY / barMax : 0) * travel()
      if (thumb.contains(e.target as Node)) {
        barDrag = { grab: e.clientY - top }
        bar.setPointerCapture(e.pointerId)
        bar.setAttribute("data-drag", "")
        html.setAttribute("data-fom-bar-drag", "")
      } else {
        const p = Math.max(0, Math.min(1, (e.clientY - BAR_PAD - THUMB_H / 2) / travel()))
        scrollToY(p * barMax, true)
      }
    }
    const onBarMove = (e: PointerEvent) => {
      if (!barDrag) return
      const p = Math.max(0, Math.min(1, (e.clientY - barDrag.grab - BAR_PAD) / travel()))
      scrollToY(p * barMax, false)
    }
    const onBarEnd = () => {
      if (!barDrag) return
      barDrag = null
      bar.removeAttribute("data-drag")
      html.removeAttribute("data-fom-bar-drag")
    }
    const onBarEnter = () => {
      measure()
      bar.setAttribute("data-hov", "")
    }
    const onBarLeave = () => bar.removeAttribute("data-hov")

    const listen = () => {
      document.addEventListener("pointermove", onMove, { passive: true })
      document.addEventListener("pointerover", onOver, { passive: true })
      document.addEventListener("pointerdown", onDown, { passive: true })
      document.addEventListener("pointerup", onUp, { passive: true })
      document.addEventListener("click", onClick, { passive: true })
      document.addEventListener("mouseout", onLeaveWindow)
      window.addEventListener("popstate", forget)
      bar.addEventListener("pointerdown", onBarDown)
      bar.addEventListener("pointermove", onBarMove)
      bar.addEventListener("pointerup", onBarEnd)
      bar.addEventListener("pointercancel", onBarEnd)
      bar.addEventListener("pointerenter", onBarEnter)
      bar.addEventListener("pointerleave", onBarLeave)
      ro.observe(document.body)
      window.addEventListener("resize", onResize)
      measure()
    }
    const unlisten = () => {
      document.removeEventListener("pointermove", onMove)
      document.removeEventListener("pointerover", onOver)
      document.removeEventListener("pointerdown", onDown)
      document.removeEventListener("pointerup", onUp)
      document.removeEventListener("click", onClick)
      document.removeEventListener("mouseout", onLeaveWindow)
      window.removeEventListener("popstate", forget)
      bar.removeEventListener("pointerdown", onBarDown)
      bar.removeEventListener("pointermove", onBarMove)
      bar.removeEventListener("pointerup", onBarEnd)
      bar.removeEventListener("pointercancel", onBarEnd)
      bar.removeEventListener("pointerenter", onBarEnter)
      bar.removeEventListener("pointerleave", onBarLeave)
      ro.disconnect()
      window.removeEventListener("resize", onResize)
      onBarEnd()
    }

    const setEnabled = (on: boolean) => {
      if (enabled === on) return
      enabled = on
      if (on) {
        html.setAttribute("data-fom-cursor", "")
        listen()
      } else {
        html.removeAttribute("data-fom-cursor")
        unlisten()
        show(false)
        loop.sleep()
        if (down) onUp()
      }
    }

    const setPointer = () => {
      system = getFx().mode !== "high"
      if (system) html.setAttribute("data-fom-pointer", "system")
      else html.removeAttribute("data-fom-pointer")
      if (visible) loop.wake()
    }
    setPointer()
    const offFx = onFx(setPointer)

    setEnabled(query.matches)
    const onQuery = () => setEnabled(query.matches)
    query.addEventListener("change", onQuery)

    return () => {
      query.removeEventListener("change", onQuery)
      offScroll()
      offFx()
      html.removeAttribute("data-fom-pointer")
      window.clearTimeout(settle)
      window.clearTimeout(recheckT)
      setEnabled(false)
      apply(null)
      loop.stop()
    }
  }, [scrollY])

  return (
    <CursorContext.Provider value={api}>
      {children}
      <div
        ref={rootRef}
        className={styles.root}
        data-state="idle"
        data-visible="0"
        data-reduced={reduced ? "1" : undefined}
        aria-hidden="true"
        data-valecms-hide-in-editor=""
      >
        <div ref={scRef} className={styles.sc}>
          <svg viewBox="0 0 60 60" focusable="false">
            <path className={styles.hl} d={SCRIBBLE} />
            <path className={styles.ink} d={SCRIBBLE} />
          </svg>
        </div>
        <div ref={ntRef} className={styles.nt}>
          <div ref={ppRef} className={styles.pp}>
            <i className={styles.tape} />
            <span ref={wordRef} />
          </div>
        </div>
        <div ref={dotRef} className={styles.dotPos}>
          <div className={styles.dot} />
        </div>
      </div>
      <div ref={barRef} className={styles.bar} data-cursor-bar="" data-sfx-skip="" aria-hidden="true">
        <i className={styles.trk} />
        <div ref={thumbRef} className={styles.th}>
          <div className={styles.thIn}>
            <i className={styles.tape} />
            <span ref={pctRef} className={styles.pct}>
              0 %
            </span>
          </div>
        </div>
      </div>
    </CursorContext.Provider>
  )
}

/**
 * Ref pro prvek s vlastním chováním kurzoru. Vrací stabilní callback ref
 * (mění se jen se změnou popisku/varianty).
 *
 *   const dragRef = useCursorRef<HTMLDivElement>({ variant: "drag", label: "táhni ↔" })
 *   <div ref={dragRef}>…</div>
 *
 * Mimo `CursorProvider` (Studio, testy) je to neškodný no-op.
 */
export function useCursorRef<T extends Element>(spec: CursorSpec) {
  const registry = useContext(CursorContext)
  const { label, variant } = spec
  const nodeRef = useRef<T | null>(null)

  return useCallback(
    (node: T | null) => {
      if (!registry) return
      if (nodeRef.current && nodeRef.current !== node) registry.unregister(nodeRef.current)
      nodeRef.current = node
      if (node) {
        registry.register(node, { label, variant })
        return () => {
          registry.unregister(node)
          if (nodeRef.current === node) nodeRef.current = null
        }
      }
    },
    [registry, label, variant]
  )
}
