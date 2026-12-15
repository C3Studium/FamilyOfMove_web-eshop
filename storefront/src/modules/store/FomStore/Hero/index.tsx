"use client"

/*
 * Hero e-shopu — filmový slider z výzvy e-shopu (prototyp 04-eshop, `.shopcta`),
 * přes celé okno. Vlevo dole „duchové" nadpisu výpisu (neviditelná místa, kam
 * se nadpis výpisu při načtení přesune — viz `useHeadingMorph`), pod nimi
 * „Scrolluj k merchi" + kategorie a důvěryhodnostní řádek.
 *
 * Engine filmu je kopie domovské výzvy (`./film.ts`, navíc `wordFrom`: slovo
 * ESHOP začíná až za nadpisem).
 */
import { editable } from "@c3studium/valecms/edit"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { itemFieldPath, itemText, type CopyBlock } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import type { ShopSlide } from "@modules/home/ShopCta/slides"
import { useGate } from "@/motion/LoadProvider"
import { usePerformance } from "@/providers/PerformanceProvider"
import { getImageProps } from "next/image"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type RefObject,
} from "react"
import { HERO_RIM, HERO_TEAR, tornNote } from "../torn"
import { sizeGhost, type MorphRefs } from "../useHeadingMorph"
import { createFilm, type Film, type FilmLayout } from "./film"
import s from "./style.module.scss"

const DUR_S = 6
const CROSSES: [number, number][] = [
  [0.24, 0.2],
  [0.48, 0.12],
  [0.94, 0.4],
  [0.06, 0.42],
  [0.9, 0.86],
]
/** Telefon na šířku (`h(phs)` v _breakpoints.scss): film stojí na jednom záběru, nadpis leží na něm. */
const PHONE_LANDSCAPE = "(min-width: 480px) and (max-height: 520px) and (orientation: landscape)"
const NOTE_1 = tornNote(70)
const NOTE_2 = tornNote(71)

type Marks = { W: number; H: number; arrow: { ax: number; ay: number; tx: number; ty: number } | null }

const pad = (n: number) => String(n).padStart(2, "0")
const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ")

const optimized = (src: string, width: number, height: number) => {
  try {
    return getImageProps({ src, alt: "", width, height, quality: 75 }).props.src ?? src
  } catch {
    return src
  }
}

export type HeroCategory = { handle: string; name: string }

type Props = {
  block?: CopyBlock
  slides: ShopSlide[]
  categories: HeroCategory[]
  /** Nadpis a odstavec výpisu — duchové v heru je zrcadlí. */
  title: string
  headline: string
  refs: MorphRefs
  hot: boolean
  setHot: (on: boolean) => void
  /** Kategorie z hera: nastaví filtr a dojede na výpis. */
  onCategory: (handle: string | null) => void
  /** Film přeměřil rozvržení — nadpis se má přeměřit taky. */
  onLayout: () => void
}

export default function Hero({ block, slides, categories, title, headline, refs, hot, setHot, onCategory, onLayout }: Props) {
  useEditRerender()
  const { go: gateGo } = useGate()
  const { heavy } = usePerformance()
  const reduced = useSiteReducedMotion()

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const tagRef = useRef<HTMLAnchorElement>(null)
  const timecodeRef = useRef<HTMLDivElement>(null)
  const filmRef = useRef<Film | null>(null)
  const stackRef = useRef(true)
  const tagInPending = useRef(false)
  const tagAnims = useRef<Animation[]>([])

  const [cur, setCur] = useState(0)
  const [tagIdx, setTagIdx] = useState(0)
  const [cycle, setCycle] = useState(0)
  const [visible, setVisible] = useState(false)
  const [entered, setEntered] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [marks, setMarks] = useState<Marks>({ W: 0, H: 0, arrow: null })
  const [phone, setPhone] = useState(false)

  useEffect(() => {
    const mq = window.matchMedia(PHONE_LANDSCAPE)
    const on = () => setPhone(mq.matches)
    on()
    mq.addEventListener("change", on)
    return () => mq.removeEventListener("change", on)
  }, [])

  const count = slides.length
  const multi = count > 1
  const live = heavy && !reduced && !phone
  const isIn = gateGo && entered
  const paused = hovered || focused || !visible

  const t = (label: string, fallback: string) => itemText(block, label, fallback)
  const ed = (label: string) => {
    const path = itemFieldPath(block, label)
    return path ? editable(block, path) : {}
  }
  const tag2Title = t("tag2.title", "Snapback 3D logo\nbatoh · náramky").split(/\n|<br\s*\/?>/i)

  const filmSlides = useMemo(
    () =>
      slides.map((slide) => ({
        kind: slide.kind,
        cx: slide.cx,
        pt: slide.pt,
        bg: optimized(slide.bg, slide.bgW, slide.bgH),
        cut: optimized(slide.cut, slide.cutW, slide.cutH),
      })),
    [slides]
  )

  /* ── značky (křížky + šipka od cenovky k výrobku) ──────────────────────── */
  const placeMarks = useCallback(() => {
    const stage = refs.stage.current
    if (!stage) return
    const r = stage.getBoundingClientRect()
    let arrow: Marks["arrow"] = null
    const tag = tagRef.current
    if (!stackRef.current && tag) {
      const t1 = tag.getBoundingClientRect()
      const p = filmRef.current?.point() ?? null
      arrow = {
        ax: t1.left - r.left - 6,
        ay: t1.top - r.top + t1.height * 0.55,
        tx: p ? p[0] : r.width * 0.62,
        ty: p ? p[1] : r.height * 0.36,
      }
    }
    setMarks({ W: r.width, H: r.height, arrow })
  }, [refs.stage])

  const handleLayout = useCallback(
    (layout: FilmLayout) => {
      const sheet = refs.sheet.current
      stackRef.current = layout.stack
      if (sheet) {
        if (layout.stack) sheet.style.removeProperty("--wb")
        else sheet.style.setProperty("--wb", Math.max(28, layout.H * 0.06) + "px")
      }
      placeMarks()
      requestAnimationFrame(onLayout)
    },
    [placeMarks, onLayout, refs.sheet]
  )

  const onSwap = useCallback(
    (i: number) => {
      setCur(i)
      setCycle((c) => c + 1)
      window.setTimeout(placeMarks, 60)
      const tag = tagRef.current
      tagAnims.current.forEach((a) => a.cancel())
      tagAnims.current = []
      if (!tag || reduced || typeof tag.animate !== "function") {
        setTagIdx(i)
        return
      }
      const out = tag.animate(
        [
          { opacity: 1, translate: "0 0" },
          { opacity: 0, translate: "0 10px" },
        ],
        { duration: 160, fill: "forwards" }
      )
      tagAnims.current = [out]
      out.onfinish = () => {
        tagInPending.current = true
        setTagIdx(i)
      }
    },
    [placeMarks, reduced]
  )

  useLayoutEffect(() => {
    if (!tagInPending.current) return
    tagInPending.current = false
    const tag = tagRef.current
    if (!tag) return
    const back = tag.animate(
      [
        { opacity: 0, translate: "0 -10px" },
        { opacity: 1, translate: "0 0" },
      ],
      { duration: 420, easing: "cubic-bezier(.16,1,.3,1)", fill: "forwards" }
    )
    tagAnims.current.forEach((a) => a.cancel())
    tagAnims.current = [back]
    back.onfinish = () => back.cancel()
  }, [tagIdx])

  const handlers = useRef({ onSwap, handleLayout })
  handlers.current = { onSwap, handleLayout }

  /* ── pozorovatelé ──────────────────────────────────────────────────────── */
  useEffect(() => {
    const stage = refs.stage.current
    if (!stage) return
    const visIo = new IntersectionObserver((es) => setVisible(!!es[0]?.isIntersecting), { threshold: 0.05 })
    const inIo = new IntersectionObserver(
      (es) => {
        if (es[0]?.isIntersecting) {
          setEntered(true)
          inIo.disconnect()
        }
      },
      { threshold: 0.3 }
    )
    visIo.observe(stage)
    inIo.observe(stage)
    return () => {
      visIo.disconnect()
      inIo.disconnect()
    }
  }, [refs.stage])

  /* ── engine ────────────────────────────────────────────────────────────── */
  useEffect(() => {
    const canvas = canvasRef.current
    const sheet = refs.sheet.current
    if (!canvas || !sheet || !filmSlides.length) return
    const film = createFilm({
      canvas,
      slides: filmSlides,
      timecode: timecodeRef.current,
      isStack: () => getComputedStyle(sheet).getPropertyValue("--e-stack").trim() !== "0",
      wordFrom: (w, h) => {
        sizeGhost(refs, w, h)
        const ghost = refs.ghost.current
        const stage = refs.stage.current
        if (!ghost || !stage) return null
        return ghost.getBoundingClientRect().right - stage.getBoundingClientRect().left + Math.min(70, w * 0.04)
      },
      onSwap: (i) => handlers.current.onSwap(i),
      onLayout: (layout) => handlers.current.handleLayout(layout),
    })
    filmRef.current = film
    return () => {
      film.destroy()
      filmRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filmSlides])

  useEffect(() => {
    filmRef.current?.setLive(live)
  }, [live, filmSlides])

  useEffect(() => {
    filmRef.current?.setVisible(visible)
  }, [visible, filmSlides])

  useEffect(() => {
    filmRef.current?.setHot(hot)
  }, [hot])

  useEffect(() => {
    if (!isIn) return
    const id = window.setTimeout(placeMarks, 900)
    return () => window.clearTimeout(id)
  }, [isIn, placeMarks])

  useEffect(() => {
    const stage = refs.stage.current
    if (!stage) return
    const ro = new ResizeObserver(() => placeMarks())
    ro.observe(stage)
    document.fonts?.ready.then(() => placeMarks()).catch(() => {})
    return () => ro.disconnect()
  }, [placeMarks, refs.stage])

  useEffect(
    () => () => {
      tagAnims.current.forEach((a) => a.cancel())
    },
    []
  )

  const goTo = useCallback(
    (index: number) => {
      const i = ((index % count) + count) % count
      const film = filmRef.current
      if (film) film.go(i)
      else if (i !== cur) onSwap(i)
    },
    [count, cur, onSwap]
  )

  const pick = (handle: string | null) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    event.preventDefault()
    onCategory(handle)
  }

  const slide = slides[tagIdx] ?? slides[0]
  const lastOn = cur === count - 1
  const accessories = categories.find((c) => c.handle === "doplnky")?.handle ?? null
  const sheetStyle = { "--tear": HERO_TEAR, "--rim": HERO_RIM } as CSSProperties

  return (
    <section className={s.shopcta} aria-label={t("chip", "E-shop")}>
      <div
        ref={refs.sheet}
        className={cx(s.sheet, isIn && s.isIn, hot && s.isHot, paused && s.isPaused, visible && s.isLive)}
        style={sheetStyle}
      >
        <i className={s.shd} aria-hidden="true" />
        <div
          ref={refs.stage}
          className={s.stage}
          onPointerEnter={(e) => e.pointerType === "mouse" && setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onFocus={() => setFocused(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false)
          }}
        >
          <canvas ref={canvasRef} className={s.film} aria-hidden="true" />
          <div className={s.ytint} aria-hidden="true" />
          <div className={s.vig} aria-hidden="true" />
          <div className={s.scan} aria-hidden="true" />
          <div className={s.grain} aria-hidden="true" />
          <div className={s.shade} aria-hidden="true" />

          <svg
            className={s.marks}
            aria-hidden="true"
            viewBox={marks.W ? `0 0 ${marks.W.toFixed(1)} ${marks.H.toFixed(1)}` : undefined}
            preserveAspectRatio="none"
          >
            {marks.W > 0 &&
              CROSSES.map(([x, y], i) => {
                const X = x * marks.W
                const Y = y * marks.H
                return <path key={i} className={cx(s.cross, i === 2 && s.crossY)} d={`M${X - 6} ${Y}H${X + 6}M${X} ${Y - 6}V${Y + 6}`} />
              })}
            {marks.arrow && (
              <>
                <path
                  className={s.doodle}
                  pathLength={1}
                  d={(() => {
                    const { ax, ay, tx, ty } = marks.arrow
                    return `M${ax} ${ay} C ${ax - 50} ${ay - 6}, ${tx + 70} ${ty + 40}, ${tx + 14} ${ty + 6} M ${tx + 30} ${ty - 6} L ${tx + 12} ${ty + 5} L ${tx + 30} ${ty + 18}`
                  })()}
                />
                <path
                  className={s.doodle}
                  pathLength={1}
                  d={(() => {
                    const { W, H } = marks
                    return `M${W * 0.34} ${H * 0.2} L ${W * 0.345} ${H * 0.12} L ${W * 0.36} ${H * 0.17} L ${W * 0.37} ${H * 0.1} L ${W * 0.38} ${H * 0.17} L ${W * 0.395} ${H * 0.12} L ${W * 0.4} ${H * 0.2} Z`
                  })()}
                />
              </>
            )}
          </svg>

          <div className={cx(s.reel, s.reelTl)} aria-hidden="true">
            <i className={s.rec} />
            <span {...ed("reel.tl")}>{t("reel.tl", "REC · FoM merch")}</span>
          </div>
          <div className={cx(s.reel, s.reelTr)} aria-hidden="true">
            <span {...ed("reel.tr")}>{t("reel.tr", "Obchod · 2026")}</span>
          </div>
          <div ref={timecodeRef} className={cx(s.reel, s.reelBr)} aria-hidden="true">
            00:00:00:00
          </div>

          {multi && (
            <div className={s.idx} role="group" aria-label="Produkty">
              <button type="button" className={s.arrow} aria-label="Předchozí" onClick={() => goTo(cur - 1)}>
                ←
              </button>
              {slides.map((item, i) => (
                <button
                  key={i}
                  type="button"
                  className={cx(s.idxBtn, i === cur && s.on)}
                  aria-pressed={i === cur}
                  aria-label={`Produkt ${i + 1}: ${item.n}`}
                  onClick={() => goTo(i)}
                >
                  {pad(i + 1)}
                  {i === cur && (
                    <span
                      key={cycle}
                      className={s.tick}
                      style={{ "--dur": `${DUR_S}s` } as CSSProperties}
                      aria-hidden="true"
                      onAnimationEnd={() => goTo(i + 1)}
                    />
                  )}
                </button>
              ))}
              <button type="button" className={s.arrow} aria-label="Další" onClick={() => goTo(cur + 1)}>
                →
              </button>
            </div>
          )}
          <div className={s.slab} aria-hidden="true">
            ↓ {slides[cur]?.lab}
          </div>

          {slide && (
            <LocalizedClientLink
              ref={tagRef}
              href={slide.href}
              className={cx(s.tag, s.tag1)}
              style={{ "--r": "3deg", "--d": ".5s", "--nc": NOTE_1 } as CSSProperties}
            >
              <small className={s.tagSmall}>{slide.k}</small>
              <b className={s.tagName}>{slide.n}</b>
              <span className={s.price}>{slide.p}</span>
              <span className={s.buy} {...ed("tag.buy")}>
                {t("tag.buy", "Koupit →")}
              </span>
            </LocalizedClientLink>
          )}
          <LocalizedClientLink
            href={accessories ? `/store?k=${accessories}` : "/store"}
            onClick={pick(accessories)}
            className={cx(s.tag, s.tag2, s.tagY, !lastOn && s.tagOff)}
            style={{ "--r": "-4deg", "--d": ".7s", "--nc": NOTE_2 } as CSSProperties}
            aria-hidden={!lastOn || undefined}
            tabIndex={lastOn ? undefined : -1}
          >
            <small className={s.tagSmall} {...ed("tag2.small")}>
              {t("tag2.small", "Taky v e-shopu")}
            </small>
            <b className={s.tagName} {...ed("tag2.title")}>
              {tag2Title.map((line, i) => (
                <span key={i}>
                  {i > 0 && <br />}
                  {line.trim()}
                </span>
              ))}
            </b>
            <span className={s.price} {...ed("tag2.price")}>
              {t("tag2.price", "od 49 Kč")}
            </span>
          </LocalizedClientLink>
        </div>

        <div ref={refs.heroCopy} className={s.copy}>
          <div className={s.kick}>
            <span className={s.chip} {...ed("chip")}>
              {t("chip", "E-shop")}
            </span>
            <span {...ed("kicker")}>{t("kicker", "Merch Family of Move")}</span>
          </div>
          {/* Místa, kam se při načtení přesune nadpis výpisu (jen rozvržení vedle sebe). */}
          <div ref={refs.ghost as RefObject<HTMLDivElement>} className={s.ghost} aria-hidden="true">
            <span>
              <i ref={refs.g1 as RefObject<HTMLElement>}>{title}</i>
            </span>
            <span>
              <i ref={refs.g2 as RefObject<HTMLElement>}>{headline}</i>
            </span>
          </div>
          <p ref={refs.gsub as RefObject<HTMLParagraphElement>} className={s.gsub} aria-hidden="true" />
          <div className={s.act}>
            <a
              className={s.hint}
              href="#obchod"
              onClick={pick(null)}
              onPointerEnter={() => setHot(true)}
              onPointerLeave={() => setHot(false)}
              onFocus={() => setHot(true)}
              onBlur={() => setHot(false)}
            >
              <i aria-hidden="true" />
              <span {...ed("hint")}>{t("hint", "Scrolluj k merchi")}</span>
            </a>
            {categories.length > 0 && (
              <nav className={s.cats} aria-label="Kategorie">
                {categories.map((c) => (
                  <LocalizedClientLink key={c.handle} href={`/store?k=${c.handle}`} onClick={pick(c.handle)}>
                    {c.name}
                  </LocalizedClientLink>
                ))}
              </nav>
            )}
          </div>
          <div className={s.trust}>
            <span {...ed("trust.1")}>{t("trust.1", "doprava od 79 Kč")}</span>
            <span {...ed("trust.2")}>{t("trust.2", "vrácení do 30 dnů")}</span>
          </div>
        </div>
      </div>
    </section>
  )
}
