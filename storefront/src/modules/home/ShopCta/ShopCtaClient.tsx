"use client"

import { editable } from "@c3studium/valecms/edit"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import {
  itemFieldPath,
  itemText,
  type CopyBlock,
  type CopyButton,
} from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useGate } from "@/motion/LoadProvider"
import { useHeavyFx } from "@/providers/PerformanceProvider"
import { cancelFrame, frame } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import { pointerDepth } from "@/motion/pointer-depth"
import { offsetWithin, trackGeo } from "@/motion/scroll-geometry"
import { useChapter } from "../Scroll/context"
import { getImageProps } from "next/image"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react"
import { createFilm, type Film, type FilmLayout } from "./film"
import type { ShopSlide } from "./slides"
import { CTA_TOP, CTA_UNDER, NOTE_1, NOTE_2, RIM, TEAR } from "./torn"
import s from "./style.module.scss"

/* Jak dlouho stojí jeden záběr (běžící čárka pod číslem v přepínači). */
const DUR_S = 6
/* Slovo ESHOP vyjede až po textu (≈0,7 s) a cenovkách (1,05 / 1,25 s). */
// Zkráceno 4. 12. 2026 (testeři: „čekám, až se sekce dostaví") — vše stojí do ~0,9 s.
const WORD_DELAY_MS = 780

/* Zaměřovací křížky v záběru (0–1 šířky / výšky); třetí je žlutý. */
const CROSSES: [number, number][] = [
  [0.24, 0.2],
  [0.48, 0.12],
  [0.94, 0.4],
  [0.06, 0.42],
  [0.9, 0.86],
]

type Marks = {
  W: number
  H: number
  arrow: { ax: number; ay: number; tx: number; ty: number } | null
}

const pad = (n: number) => String(n).padStart(2, "0")

/* Přes optimalizátor Next (stejný původ → plátno se nezašpiní a jde i WebP/AVIF). */
const optimized = (src: string, width: number, height: number) => {
  try {
    return getImageProps({ src, alt: "", width, height, quality: 75 }).props.src ?? src
  } catch {
    return src
  }
}

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ")

export default function ShopCtaClient({
  block,
  cta,
  ctaLabel,
  slides: given,
  fallback,
}: {
  block?: CopyBlock
  cta?: CopyButton
  ctaLabel: string
  slides: ShopSlide[]
  /** Záběry z prototypu, když se nenačte fotka žádného výrobku. */
  fallback: ShopSlide[]
}) {
  useEditRerender()
  const { go: gateGo } = useGate()
  const { on: heavy } = useHeavyFx("shop-film", { kind: "2d", weight: "heavy" })
  const reduced = useSiteReducedMotion()

  const sheetRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const copyRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const tagRef = useRef<HTMLAnchorElement>(null)
  /** Vrstvy hloubky: obal každé cenovky a značky filmu (REC, 05 / E-SHOP, čas, čísla záběrů). */
  const tag1Ref = useRef<HTMLDivElement>(null)
  const tag2Ref = useRef<HTMLDivElement>(null)
  const farRefs = useRef<(HTMLElement | null)[]>([])
  const timecodeRef = useRef<HTMLSpanElement>(null)
  const filmRef = useRef<Film | null>(null)
  const stackRef = useRef(true)
  const tagInPending = useRef(false)
  const tagAnims = useRef<Animation[]>([])

  const [cur, setCur] = useState(0)
  const [tagIdx, setTagIdx] = useState(0)
  const [cycle, setCycle] = useState(0)
  const [near, setNear] = useState(false)
  const [visible, setVisible] = useState(false)
  const [entered, setEntered] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [hot, setHot] = useState(false)
  const [marks, setMarks] = useState<Marks>({ W: 0, H: 0, arrow: null })

  /* Výrobek, jehož fotka se nenačetla, vypadne (i z čísel záběrů); když
     nezbude žádný, nastoupí záběry z prototypu. Klíč = adresa výřezu. */
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set())
  const slides = useMemo(() => {
    const ok = given.filter((slide) => !broken.has(slide.cut))
    return ok.length ? ok : fallback
  }, [given, fallback, broken])
  const count = slides.length
  const multi = count > 1
  const live = heavy && !reduced
  const isIn = gateGo && entered
  const paused = hovered || focused || !visible

  /* ── texty ze Studia ───────────────────────────────────────────────────── */
  const t = (label: string, fallback: string) => itemText(block, label, fallback)
  const ed = (label: string) => {
    const path = itemFieldPath(block, label)
    return path ? editable(block, path) : {}
  }
  const tag2Title = t("tag2.title", "Snapback 3D logo\nbatoh · náramky").split(/\n|<br\s*\/?>/i)

  /* ── záběry pro plátno ─────────────────────────────────────────────────── */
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
    const stage = stageRef.current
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
  }, [])

  /* ── rozvržení od enginu: sloupec textu končí tam, kde začíná ESHOP ──────── */
  const onLayout = useCallback(
    (layout: FilmLayout) => {
      const sheet = sheetRef.current
      const heading = headingRef.current
      const copy = copyRef.current
      stackRef.current = layout.stack
      if (!sheet || !heading || !copy) return
      if (layout.stack) {
        sheet.style.removeProperty("--wx")
        sheet.style.removeProperty("--wb")
        heading.style.removeProperty("--hfs")
      } else {
        sheet.style.setProperty("--wx", ((layout.wordX / layout.W) * 100).toFixed(2) + "%")
        sheet.style.setProperty("--wb", Math.max(28, layout.H * 0.06) + "px")
        /* Nadpis přes šířku sloupce (2 řádky), nikdy vyšší než slovo. */
        const cap = layout.fs * 0.74
        const col = copy.clientWidth
        heading.style.setProperty("--hfs", "100px")
        const w = heading.scrollWidth || 1
        heading.style.setProperty("--hfs", Math.min(((100 * col) / w) * 0.97, cap * 0.42).toFixed(1) + "px")
      }
      placeMarks()
    },
    [placeMarks]
  )

  /* ── střih: cenovka odjede, přepíše se, přijede ────────────────────────── */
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
    /* Po dojezdu vrátí cenovku stylům (najetí myší, vstup sekce). */
    back.onfinish = () => back.cancel()
  }, [tagIdx])

  /* Callbacky pro engine přes ref — engine se kvůli nim nevytváří znovu. */
  const handlers = useRef({ onSwap, onLayout })
  handlers.current = { onSwap, onLayout }

  /** Posun stránky z framer-motion — jeden sdílený posluchač pro celý web. */
  const pageY = usePageScrollY()
  /** Kapitola: horní hrana jejího obsahu v okně bez měření ve snímku (Scroll/context). */
  const chapter = useChapter()
  const viewTop = chapter?.viewTop
  const chapterInner = chapter?.innerRef

  /* ── příjezd fotky (scroll): jak list vyjíždí zdola, fotka se z přiblížení
     a lehkého posunu usadí, zprůhlední se závoj a dojede trochu pomaleji než
     list (paralaxa). `--en` 0 → 1 na listu, zbytek je CSS (.film, .veil).
     Výška okna z clientHeight (ne innerHeight). ─────────────────────────── */
  useEffect(() => {
    const sheet = sheetRef.current
    const stage = stageRef.current
    if (!sheet || !stage || reduced) return
    let last = -1
    /* Poloha fotky = horní hrana kapitoly + stálý odstup uvnitř ní (přeměří se
       jen při změně rozvržení). Bez kapitoly obdélník jako dřív. */
    let vh = document.documentElement.clientHeight || 1
    let rel = 0
    const inner = chapterInner?.current
    const offGeo = inner && viewTop
      ? trackGeo(stage, (g) => {
          vh = g.vh || 1
          rel = offsetWithin(stage, inner)
          paint()
        })
      : null
    // deklarace funkce (ne const): trackGeo výše ji volá hned při přihlášení
    function paint() {
      const top = inner && viewTop ? viewTop.get() + rel : stage!.getBoundingClientRect().top
      // 0 = horní hrana fotky u spodku okna, 1 = fotka usazená (horní třetina)
      const k = Math.max(0, Math.min(1, (vh - top) / (vh * 0.78)))
      const e = 1 - Math.pow(1 - k, 3)
      if (Math.abs(e - last) < 0.002) return
      last = e
      sheet!.style.setProperty("--en", e.toFixed(4))
    }
    // scroll z framer-motion (sdílený posluchač, jednou za snímek); změna
    // velikosti okna přes jeho snímek taky (frame.read), žádná vlastní smyčka
    paint()
    const off = (viewTop ?? pageY).on("change", paint)
    const onResize = () => {
      vh = document.documentElement.clientHeight || 1
      frame.read(paint)
    }
    window.addEventListener("resize", onResize)
    return () => {
      off()
      offGeo?.()
      cancelFrame(paint)
      window.removeEventListener("resize", onResize)
      sheet.style.removeProperty("--en")
    }
  }, [reduced, pageY, viewTop, chapterInner])

  /* ── pozorovatelé: blízko (načíst), na obrazovce (smyčka), vstup ───────── */
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const nearIo = new IntersectionObserver(
      (es) => {
        if (es[0]?.isIntersecting) {
          setNear(true)
          nearIo.disconnect()
        }
      },
      { rootMargin: "600px 0px" }
    )
    const visIo = new IntersectionObserver((es) => setVisible(!!es[0]?.isIntersecting), { threshold: 0.05 })
    const inIo = new IntersectionObserver(
      (es) => {
        if (es.some((e) => e.isIntersecting)) {
          setEntered(true)
          inIo.disconnect()
        }
      },
      { threshold: 0.18 }
    )
    nearIo.observe(stage)
    visIo.observe(stage)
    inIo.observe(stage)
    // Telefon naležato má text NAD filmem — nástup spustí i text sám.
    // Jinde je text pod filmem nebo v něm, takže film přijde na řadu dřív.
    if (copyRef.current) inIo.observe(copyRef.current)
    return () => {
      nearIo.disconnect()
      visIo.disconnect()
      inIo.disconnect()
    }
  }, [])

  /* ── engine ────────────────────────────────────────────────────────────── */
  useEffect(() => {
    const canvas = canvasRef.current
    const sheet = sheetRef.current
    if (!near || !canvas || !sheet) return
    const film = createFilm({
      canvas,
      slides: filmSlides,
      timecode: timecodeRef.current,
      isStack: () => getComputedStyle(sheet).getPropertyValue("--e-stack").trim() !== "0",
      onSwap: (i) => handlers.current.onSwap(i),
      onLayout: (layout) => handlers.current.onLayout(layout),
      onBroken: (indices) =>
        setBroken((prev) => {
          const add = indices.map((i) => slides[i]?.cut).filter((cut): cut is string => !!cut && !prev.has(cut))
          return add.length ? new Set([...Array.from(prev), ...add]) : prev
        }),
    })
    filmRef.current = film
    return () => {
      film.destroy()
      filmRef.current = null
    }
  }, [near, filmSlides])

  /* Nová sada záběrů (vypadl výrobek) = nový film od prvního záběru. */
  useEffect(() => {
    setCur(0)
    setTagIdx(0)
  }, [filmSlides])

  useEffect(() => {
    filmRef.current?.setLive(live)
  }, [live, near, filmSlides])

  /* ── pořadí vstupu: text → fotka → cenovky → nakonec slovo ESHOP zespodu ── */
  useEffect(() => {
    const film = filmRef.current
    if (!film || !live) return
    if (isIn) film.revealWord(WORD_DELAY_MS)
    else film.hideWord()
  }, [isIn, live, near, filmSlides])

  /* ── umělá hloubka (jako karty „O nás"): list se lehce natočí za myší,
     vrstvy se posunou každá jinak — pozadí, fotka, slovo a postava v plátně
     (film.setDepth), text, značky a cenovky přes refy (jen `transform`).
     Poloha sekce v okně dává slovu ESHOP paralaxu. Jen myš a plný výkon. ── */
  useEffect(() => {
    const sheet = sheetRef.current
    if (!sheet || !live) return
    const t = { x: 0, y: 0 }
    const move = (el: HTMLElement | null | undefined, x: number, y: number) => {
      if (el) el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`
    }
    const layers = () => [copyRef.current, tag1Ref.current, tag2Ref.current, ...farRefs.current]
    /* Střed listu v okně ze sdílené geometrie (viz `--en` výše), ne obdélník ve snímku. */
    let vh = document.documentElement.clientHeight || 1
    let rel = 0
    let sh = sheet.offsetHeight
    const inner = chapterInner?.current
    const offGeo = inner && viewTop
      ? trackGeo(sheet, (g) => {
          vh = g.vh || 1
          rel = offsetWithin(sheet, inner)
          sh = g.height
        })
      : null
    const film = () => {
      const top = inner && viewTop ? viewTop.get() + rel : sheet.getBoundingClientRect().top
      filmRef.current?.setDepth(t.x, t.y, Math.max(-1, Math.min(1, (top + sh / 2 - vh / 2) / vh)))
    }
    const stop = pointerDepth(sheet, (x, y, toX, toY) => {
      // plátno si dojezd dělá samo, dostává cíl
      t.x = toX
      t.y = toY
      sheet.style.transform = `perspective(1800px) rotateY(${(x * 1.6).toFixed(3)}deg) rotateX(${(y * -1.2).toFixed(3)}deg)`
      move(copyRef.current, x * 12, y * 7)
      move(tag1Ref.current, x * 26, y * 14)
      move(tag2Ref.current, x * 18.2, y * 9.8)
      farRefs.current.forEach((el) => move(el, x * -5, y * -3))
      film()
    })
    // scroll posouvá jen slovo v plátně — vrstev v DOM se netýká
    const onScroll = () => frame.update(film)
    onScroll()
    const offScroll = pageY.on("change", onScroll)
    return () => {
      stop()
      cancelFrame(film)
      offScroll()
      offGeo?.()
      sheet.style.transform = ""
      layers().forEach((el) => {
        if (el) el.style.transform = ""
      })
    }
  }, [live, near, filmSlides, pageY, viewTop, chapterInner])

  useEffect(() => {
    filmRef.current?.setVisible(visible)
  }, [visible, near, filmSlides])

  useEffect(() => {
    filmRef.current?.setHot(hot)
  }, [hot])

  /* Šipka se dopočítá i po vstupu (cenovka dojede o 14 px) a po načtení písem. */
  useEffect(() => {
    if (!isIn) return
    const id = window.setTimeout(placeMarks, 900)
    return () => window.clearTimeout(id)
  }, [isIn, placeMarks])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const ro = new ResizeObserver(() => placeMarks())
    ro.observe(stage)
    document.fonts?.ready.then(() => placeMarks()).catch(() => {})
    return () => ro.disconnect()
  }, [placeMarks])

  useEffect(
    () => () => {
      tagAnims.current.forEach((a) => a.cancel())
    },
    []
  )

  /* ── ovládání ──────────────────────────────────────────────────────────── */
  const goTo = useCallback(
    (index: number) => {
      const i = ((index % count) + count) % count
      const film = filmRef.current
      if (film) film.go(i)
      else if (i !== cur) onSwap(i)
    },
    [count, cur, onSwap]
  )

  const slide = slides[tagIdx] ?? slides[0]
  const lastOn = cur === count - 1
  const label = ctaLabel
  const far = (i: number) => (el: HTMLElement | null) => {
    farRefs.current[i] = el
  }

  const sheetStyle = { "--tear": TEAR, "--rim": RIM } as CSSProperties
  const ctaStyle = { "--ctaT": CTA_TOP, "--ctaR": CTA_UNDER } as CSSProperties

  return (
    <div
      ref={sheetRef}
      className={cx(s.sheet, isIn && s.isIn, hot && s.isHot, paused && s.isPaused, visible && s.isLive)}
      style={sheetStyle}
    >
      <i className={s.shd} aria-hidden="true" />
      <div
        ref={stageRef}
        className={s.stage}
        onPointerEnter={(e) => e.pointerType === "mouse" && setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false)
        }}
      >
        <canvas ref={canvasRef} className={s.film} aria-hidden="true" />
        <div className={s.veil} aria-hidden="true" />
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
              return (
                <path
                  key={i}
                  className={cx(s.cross, i === 2 && s.crossY)}
                  d={`M${X - 6} ${Y}H${X + 6}M${X} ${Y - 6}V${Y + 6}`}
                />
              )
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

        <div ref={far(0)} className={cx(s.reel, s.reelTl)} aria-hidden="true">
          <i className={s.rec} />
          REC · FoM merch
        </div>
        <div ref={far(1)} className={cx(s.reel, s.reelTr)} aria-hidden="true">
          05 / E-SHOP
        </div>
        <div ref={far(2)} className={cx(s.reel, s.reelBr)} aria-hidden="true">
          <span ref={timecodeRef}>00:00:00:00</span>
        </div>

        {multi && (
          <div ref={far(3)} className={s.idx} role="group" aria-label="Produkty">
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
        <p className={s.srOnly}>E-SHOP</p>

        <div ref={tag1Ref} className={s.tagLayer}>
          {slide && (
            <LocalizedClientLink
              ref={tagRef}
              href={slide.href}
              className={cx(s.tag, s.tag1)}
              data-cursor="koukni"
              style={{ "--r": "3deg", "--d": "0.6s", "--nc": NOTE_1 } as CSSProperties}
            >
              <small className={s.tagSmall}>{slide.k}</small>
              <b className={s.tagName}>{slide.n}</b>
              <span className={s.price}>{slide.p}</span>
              <span className={s.buy}>Koupit →</span>
            </LocalizedClientLink>
          )}
        </div>
        <div ref={tag2Ref} className={s.tagLayer}>
          <LocalizedClientLink
            href="/store"
            className={cx(s.tag, s.tag2, s.tagY, !lastOn && s.tagOff)}
            data-cursor="koukni"
            style={{ "--r": "-4deg", "--d": "0.72s", "--nc": NOTE_2 } as CSSProperties}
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
      </div>

      <div ref={copyRef} className={s.copy}>
        <div className={s.kick}>
          <span className={s.chip} {...ed("chip")}>
            {t("chip", "E-shop")}
          </span>
          <span {...ed("kicker")}>{t("kicker", "Merch Family of Move")}</span>
        </div>
        <h2 ref={headingRef} id="eshop-title" className={s.heading}>
          <span className={s.ln}>
            <span {...ed("title.1")}>{t("title.1", "Přidejte se")}</span>
          </span>
          <span className={s.ln}>
            <span>
              <span {...ed("title.2")}>{t("title.2", "do")}</span>{" "}
              <span className={s.hl} {...ed("title.hl")}>
                {t("title.hl", "klanu")}
              </span>
            </span>
          </span>
        </h2>
        <p className={s.sub}>
          <span {...ed("sub")}>{t("sub", "Buďte součástí našeho týmu i mimo trénink.")}</span>{" "}
          <b {...ed("sub.b")}>{t("sub.b", "Každý nákup podporuje kroužky a kempy.")}</b>
        </p>
        <div className={s.act}>
          <LocalizedClientLink
            href="/store"
            className={s.cta}
            style={ctaStyle}
            onPointerEnter={() => setHot(true)}
            onPointerLeave={() => setHot(false)}
            onFocus={() => setHot(true)}
            onBlur={() => setHot(false)}
          >
            <span {...editable(cta, "label")}>{label}</span>
            <svg className={s.ctaArrow} viewBox="0 0 22 12" aria-hidden="true">
              <path d="M0 6h20M15 1l5 5-5 5" />
            </svg>
          </LocalizedClientLink>
          <nav className={s.cats} aria-label="Kategorie">
            <LocalizedClientLink href="/store?k=mikiny">Mikiny</LocalizedClientLink>
            <LocalizedClientLink href="/store?k=tricka">Trička</LocalizedClientLink>
            <LocalizedClientLink href="/store?k=doplnky">Doplňky</LocalizedClientLink>
          </nav>
        </div>
        <div className={s.trust}>
          <span {...ed("trust.1")}>{t("trust.1", "doprava od 79 Kč")}</span>
          <span {...ed("trust.2")}>{t("trust.2", "vrácení do 30 dnů")}</span>
        </div>
      </div>
    </div>
  )
}

