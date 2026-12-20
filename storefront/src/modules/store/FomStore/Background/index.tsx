"use client"

/*
 * Detaily v pozadí výpisu — port `#bgw` z prototypu 04-eshop: slabá obří
 * slova, zvýrazněné poznámky fixou, popisky, tiskové značky, míčky a pásky.
 *
 * - co padne na text (karty, filtry, lišta, nadpis — prvky s `data-bg-keep`),
 *   se schová, ať čtení zůstane čisté (přepočítá se po změně výpisu);
 * - na počítači se jemně posouvají za kurzorem (paralaxa podle hloubky);
 * - jednou za čas jeden z nich glitchne a slovo se vymění.
 * Pohyb jen se silným strojem (`usePerformance().heavy`) a bez omezeného pohybu,
 * smyčka stojí, když je výpis mimo obraz nebo karta prohlížeče skrytá.
 */
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { usePerformance } from "@/providers/PerformanceProvider"
import { memo, useEffect, useRef, type CSSProperties, type ReactNode } from "react"
import s from "./style.module.scss"

const WORDS = ["MERCH", "KLAN", "POHYB", "FoM", "SKOK", "2012", "DROP", "MOVE"]
const HL: [string, string][] = [
  ["od roku", "2012"],
  ["nošeno na", "tréninku"],
  ["testováno", "na zdech"],
  ["#family", "ofmove"],
  ["skoč", "do toho"],
  ["limitka", "drop 01"],
  ["keep", "moving"],
  ["vše", "pro klan"],
]
const HL_SMALL = ["poznámka", "tip", "fakt", "fom"]
const LABELS = ["fig. 01 — merch", "lot 2026 · drop 01", "size: M · fit: loose", "fit test: passed", "made for movement", "ref. FOM/12"]

type G = "arrow" | "arrowY" | "circle" | "star" | "barcode" | "dots" | "reg" | "crop" | "squig" | "mark" | "ruler" | "x"
type Item =
  | ["w" | "h" | "l" | "b" | "t", number, number, number, number, number]
  | ["g", number, number, number, G, number]

/* [druh, left %, top %, natočení, velikost/parametr, hloubka] — 1:1 z prototypu. */
const P: Item[] = [
  ["w", -6, 9, -90, 190, 6], ["w", 58, 1, 0, 150, 12], ["w", 80, 30, 0, 120, 18], ["w", -2, 52, 0, 230, 6], ["w", 42, 66, -4, 140, 12], ["w", 84, 82, 0, 110, 18], ["w", 20, 92, 0, 160, 12],
  ["h", 87, 5, -4, 0, 10], ["h", 27, 22, 3, 1, 16], ["h", 90, 46, -3, 2, 12], ["h", 2, 74, 2, 3, 16], ["h", 60, 58, -2, 4, 10], ["h", 36, 96, 3, 5, 14], ["h", 72, 90, -3, 6, 12], ["h", 6, 34, -2, 7, 16],
  ["l", 62, 13, 0, 0, 8], ["l", 14, 61, -90, 1, 8], ["l", 78, 66, 0, 2, 10], ["l", 44, 40, 0, 3, 8], ["l", 92, 96, 0, 4, 8], ["l", 2, 98, 0, 5, 8],
  ["g", 71, 8, 8, "arrow", 14], ["g", 33, 30, -12, "circle", 10], ["g", 96, 22, 0, "star", 20], ["g", 52, 35, 0, "barcode", 8], ["g", 22, 48, 0, "dots", 12], ["g", 88, 56, 0, "reg", 16], ["g", 8, 20, 0, "crop", 8],
  ["g", 64, 74, 4, "squig", 12], ["g", 30, 80, 0, "mark", 10], ["g", 74, 42, -6, "arrowY", 14], ["g", 96, 70, 90, "ruler", 8], ["g", 48, 88, 0, "x", 18], ["g", 16, 8, 0, "star", 16], ["g", 58, 49, 0, "x", 14],
  ["g", 86, 94, 0, "crop", 8], ["g", 40, 15, 0, "reg", 12], ["g", 4, 88, 0, "dots", 10],
  ["b", 68, 27, 0, 14, 22], ["b", 12, 40, 0, 10, 18], ["b", 82, 77, 0, 18, 24], ["t", 46, 4, -6, 74, 8], ["t", 94, 38, 12, 58, 10], ["t", 26, 70, 8, 64, 8],
]
const CROSSES: [number, number][] = [[18, 30], [52, 40], [90, 24], [30, 90], [70, 60], [10, 64], [56, 82]]

const BARS = [2, 6, 8, 13, 15, 16, 21, 25, 27, 28, 33, 36, 40, 42, 43, 48, 52, 54, 58, 59, 63, 66, 70, 72, 73, 78, 82, 85]

/** Tiskové značky — `{ viewBox, šířka, žlutá?, krytí, obsah }`. */
const GRAPHICS: Record<G, { vb: string; w: number; y?: boolean; o?: number; body: ReactNode }> = {
  arrow: { vb: "0 0 90 50", w: 90, body: <><path d="M4 40 C 20 8, 52 4, 80 18" /><path d="M68 8 L 81 18 L 66 24" /></> },
  arrowY: { vb: "0 0 70 70", w: 62, y: true, body: <><path d="M8 8 C 40 6, 56 26, 52 60" /><path d="M42 50 L 52 61 L 61 49" /></> },
  circle: { vb: "0 0 120 60", w: 110, y: true, body: <path d="M10 34 C 8 10, 100 4, 112 26 C 120 46, 40 58, 16 46 C 4 38, 30 18, 70 14" /> },
  star: { vb: "0 0 40 40", w: 26, body: <path d="M20 3 V 37 M3 20 H 37 M8 8 L 32 32 M32 8 L 8 32" /> },
  barcode: {
    vb: "0 0 90 40",
    w: 80,
    o: 0.18,
    body: (
      <>
        {BARS.map((x, i) => (
          <rect key={i} className={s.f} x={x} y="0" width={i % 3 ? 1 : 2} height="30" />
        ))}
        <text x="0" y="39" className={s.bcText}>
          FOM-2012-MERCH
        </text>
      </>
    ),
  },
  dots: {
    vb: "0 0 70 70",
    w: 64,
    o: 0.2,
    body: Array.from({ length: 49 }, (_, i) => {
      const x = i % 7
      const y = (i / 7) | 0
      return <circle key={i} className={s.f} cx={5 + x * 10} cy={5 + y * 10} r={(1 + ((x + y) % 7) / 3.2).toFixed(1)} />
    }),
  },
  reg: { vb: "0 0 40 40", w: 30, o: 0.3, body: <><circle cx="20" cy="20" r="11" /><path d="M20 0 V 40 M0 20 H 40" /></> },
  crop: { vb: "0 0 60 60", w: 44, o: 0.3, body: <path d="M0 18 H 18 V 0 M42 60 V 42 H 60" /> },
  squig: { vb: "0 0 120 20", w: 110, y: true, body: <path d="M2 12 C 12 2, 20 2, 26 10 S 40 18, 48 10 S 62 2, 70 10 S 84 18, 92 10 S 106 2, 118 10" /> },
  mark: {
    vb: "22 22 212 212",
    w: 54,
    o: 0.14,
    body: (
      <g className={s.mk}>
        <path d="M34,128 L128,34 L128,128 L222,128 L128,222 Z" />
        <path d="M65.33,159.33 L93.53,131.13" />
        <path d="M96.67,190.67 L128,159.33 L159.33,190.67" />
      </g>
    ),
  },
  ruler: {
    vb: "0 0 120 16",
    w: 120,
    o: 0.25,
    body: (
      <>
        <path d="M0 2 H 120" />
        {Array.from({ length: 25 }, (_, i) => (
          <path key={i} d={`M${i * 5} 2 V ${i % 5 ? 6 : 12}`} />
        ))}
      </>
    ),
  },
  x: { vb: "0 0 30 30", w: 22, y: true, body: <path d="M4 4 L 26 26 M26 4 L 4 26" /> },
}

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ")

function Background({ version }: { version: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const { heavy } = usePerformance()
  const reduced = useSiteReducedMotion()
  const live = heavy && !reduced

  /* Schovat, co padne na text. */
  useEffect(() => {
    const root = ref.current
    const scope = root?.parentElement
    if (!root || !scope) return
    let raf = 0
    const clear = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const keep = Array.from(scope.querySelectorAll<HTMLElement>("[data-bg-keep]")).map((el) => {
          const r = el.getBoundingClientRect()
          // Lepivý prvek (filtry) projede celý svůj sloupec, ne jen místo, kde stojí teď.
          const run = getComputedStyle(el).position === "sticky" && el.parentElement ? el.parentElement.getBoundingClientRect() : r
          return [r.left - 12, run.top - 12, r.right + 12, run.bottom + 12]
        })
        root.querySelectorAll<HTMLElement>("[data-it]").forEach((el) => {
          if (el.dataset.it === "w") return
          el.style.visibility = ""
          const r = el.getBoundingClientRect()
          const hit = keep.some(([l, t, R, B]) => r.left < R && r.right > l && r.top < B && r.bottom > t)
          el.style.visibility = hit ? "hidden" : ""
        })
        root.dataset.ready = ""
      })
    }
    const late = window.setTimeout(clear, 400)
    clear()
    window.addEventListener("resize", clear)
    document.fonts?.ready.then(clear).catch(() => {})
    return () => {
      cancelAnimationFrame(raf)
      window.clearTimeout(late)
      window.removeEventListener("resize", clear)
    }
  }, [version])

  /* Glitch + výměna slova, paralaxa za kurzorem. */
  useEffect(() => {
    const root = ref.current
    if (!root || !live) return
    const items = Array.from(root.querySelectorAll<HTMLElement>("[data-it]"))
    let inView = false
    const io = new IntersectionObserver((es) => (inView = es.some((e) => e.isIntersecting)), { threshold: 0 })
    io.observe(root)

    const vh = () => document.documentElement.clientHeight
    const timers: number[] = []
    const glitch = window.setInterval(() => {
      if (!inView || document.hidden) return
      const visible = items.filter((el) => {
        const r = el.getBoundingClientRect()
        return r.bottom > 0 && r.top < vh() && el.style.visibility !== "hidden"
      })
      if (!visible.length) return
      const el = visible[(Math.random() * visible.length) | 0]
      el.removeAttribute("data-g")
      void el.getBoundingClientRect()
      el.setAttribute("data-g", "")
      if (el.dataset.it === "w") {
        timers.push(
          window.setTimeout(() => {
            el.textContent = WORDS[(Math.random() * WORDS.length) | 0]
          }, 180)
        )
      }
    }, 1500)

    const fine = window.matchMedia("(pointer: fine)").matches
    let raf = 0
    const onMove = (ev: PointerEvent) => {
      if (raf || !inView) return
      raf = requestAnimationFrame(() => {
        raf = 0
        const x = ev.clientX / document.documentElement.clientWidth - 0.5
        const y = ev.clientY / vh() - 0.5
        for (const el of items) {
          const d = Number(el.dataset.d) || 8
          el.style.setProperty("--px", `${(-x * d).toFixed(1)}px`)
          el.style.setProperty("--py", `${(-y * d).toFixed(1)}px`)
        }
      })
    }
    if (fine) window.addEventListener("pointermove", onMove, { passive: true })

    return () => {
      io.disconnect()
      window.clearInterval(glitch)
      timers.forEach((id) => window.clearTimeout(id))
      cancelAnimationFrame(raf)
      window.removeEventListener("pointermove", onMove)
    }
  }, [live])

  return (
    <div ref={ref} className={s.bgw} aria-hidden="true">
      {P.map((item, i) => {
        const [type, x, y, r, v, d] = item
        const st = { left: `${x}%`, top: `${y}%`, "--r": `${r}deg` } as CSSProperties
        const common = { "data-it": type, "data-d": d }
        if (type === "w")
          return (
            <span key={i} className={cx(s.it, s.wd)} style={{ ...st, "--s": `${v}px` } as CSSProperties} {...common}>
              {WORDS[i % WORDS.length]}
            </span>
          )
        if (type === "h") {
          const [a, b] = HL[v as number]
          return (
            <p key={i} className={cx(s.it, s.hl)} style={{ ...st, "--s": `${14 + (i % 3) * 2}px` } as CSSProperties} {...common}>
              <small>{HL_SMALL[i % 4]}</small>
              {a} <b>{b}</b>
            </p>
          )
        }
        if (type === "l")
          return (
            <p key={i} className={cx(s.it, s.lab)} style={st} {...common}>
              <i />
              {LABELS[v as number]}
            </p>
          )
        if (type === "g") {
          const g = GRAPHICS[v as G]
          return (
            <svg
              key={i}
              className={cx(s.it, s.g, g.y && s.y)}
              viewBox={g.vb}
              width={g.w}
              style={{ ...st, ...(g.o ? { "--o": g.o } : {}) } as CSSProperties}
              {...common}
            >
              {g.body}
            </svg>
          )
        }
        if (type === "b")
          return <i key={i} className={cx(s.it, s.ball)} style={{ ...st, "--s": `${v}px` } as CSSProperties} {...common} />
        return <i key={i} className={cx(s.it, s.tp)} style={{ ...st, "--s": `${v}px` } as CSSProperties} {...common} />
      })}
      {CROSSES.map(([x, y], i) => (
        <i key={`c${i}`} className={s.cross} style={{ left: `${x}%`, top: `${y}%` }} />
      ))}
    </div>
  )
}

export default memo(Background)
