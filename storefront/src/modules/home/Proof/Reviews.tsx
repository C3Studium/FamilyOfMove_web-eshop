"use client"

import { useAtRest } from "@/fx/rest"
import { editable, editableDoc } from "@c3studium/valecms/edit"
import {
  type Ref,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"

import useEditRerender from "@lib/hooks/use-edit-rerender"
import { useScrollLock } from "@lib/hooks/use-scroll-lock"
import { type CopyBlock, itemFieldPath, itemText } from "@lib/util/site-copy"

import { useChapterOff } from "../Scroll/context"
import type { ProofReview } from "./data"
import { CROWN_PATHS } from "./geometry"
import s from "./reviews.module.scss"
import { useFitText } from "./useFitText"
import { useSwipeStep } from "./useSwipeStep"

type Props = {
  ref?: Ref<HTMLDivElement>
  /** Karta — míček na její horní hraně přistává. */
  cardRef: RefObject<HTMLElement | null>
  block: CopyBlock | undefined
  reviews: ProofReview[]
  mk: string
  reduced: boolean
}

const pad = (n: number) => String(n).padStart(2, "0")

/** Iniciály do kroužku místo fotky („Jméno Příjmení" → „JP"). */
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("")

/** Doba do další recenze (prototyp: 7 s, po odjetí myší z karty 3,5 s). */
const NEXT_MS = 7000
const RESUME_MS = 3500

/**
 * 03 · Recenze jako karta blogu: samy se střídají, šipkami nebo tahem
 * (prst i myš, jeden švih = jedna recenze — useSwipeStep), celá
 * recenze v okně (`<dialog>`).
 *
 * Střídání stojí, když je pod myší nebo v ní je fokus, když je karta mimo
 * obrazovku, karta prohlížeče schovaná nebo je otevřené okno — a vůbec
 * neběží s omezeným pohybem.
 */
export default function Reviews({
  ref,
  cardRef,
  block,
  reviews,
  mk,
  reduced,
}: Props) {
  useEditRerender()
  const n = reviews.length
  const [ri, setRi] = useState(0)
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  const [resume, setResume] = useState(false)
  const [inView, setInView] = useState(true)
  const [pageShown, setPageShown] = useState(true)
  // Kapitola schovaná pod jinou (čísla leží pod hero od začátku) se nestřídá.
  const chapterOff = useChapterOff()
  const atRest = useAtRest()
  const visible = pageShown && !chapterOff && !atRest
  const [userNav, setUserNav] = useState(false)
  const [drag, setDrag] = useState(false)
  const [open, setOpen] = useState(false)
  const [dlgI, setDlgI] = useState(0)
  const dlgRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const slideRef = useRef<HTMLDivElement>(null)
  const fitRef = useRef<HTMLDivElement>(null)
  const fitInnerRef = useRef<HTMLDivElement>(null)

  useFitText(fitRef, fitInnerRef, `${ri}:${reviews[ri % (n || 1)]?.key ?? ""}`)
  useSwipeStep(cardRef, slideRef, {
    onStep: (dir) => {
      if (n < 2) return
      setUserNav(true)
      setRi((i) => (i + dir + n) % n)
    },
    onDrag: setDrag,
  })

  useScrollLock(open)

  useEffect(() => {
    const card = cardRef.current
    if (!card) return
    const io = new IntersectionObserver(
      ([e]) => setInView(e?.isIntersecting ?? true),
      { threshold: 0.1 }
    )
    io.observe(card)
    const onVis = () => setPageShown(!document.hidden)
    document.addEventListener("visibilitychange", onVis)
    return () => {
      io.disconnect()
      document.removeEventListener("visibilitychange", onVis)
    }
  }, [cardRef])

  useEffect(() => {
    if (reduced || hover || focus || drag || open || !inView || !visible || n < 2)
      return
    const t = window.setTimeout(
      () => {
        setResume(false)
        setRi((i) => (i + 1) % n)
      },
      resume ? RESUME_MS : NEXT_MS
    )
    return () => window.clearTimeout(t)
  }, [ri, reduced, hover, focus, drag, open, inView, visible, resume, n])

  /* Okno: stav Reactu → showModal / close. Esc a klik vedle zavřou přes `onClose`. */
  useEffect(() => {
    const dlg = dlgRef.current
    if (!dlg) return
    if (open && !dlg.open) dlg.showModal()
    if (!open && dlg.open) dlg.close()
  }, [open])

  if (!n) return null

  const r = reviews[ri % n]
  const d = reviews[dlgI % n]
  const go = (delta: number) => {
    setUserNav(true)
    setRi((i) => (i + delta + n) % n)
  }
  const wipe = reduced ? undefined : s.wipe
  const paused = hover || focus || drag || open || !inView || !visible

  return (
    <div
      ref={ref}
      className={s.reviews}
      role="group"
      aria-roledescription="carousel"
      aria-label="Recenze"
    >
      <article
        ref={cardRef}
        className={s.card}
        data-paused={paused || undefined}
        data-swipe={n > 1 || undefined}
        // Vodorovný tah = další recenze; svislý posun nechat stránce.
        data-lenis-prevent-touch=""
        aria-live={userNav ? "polite" : "off"}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => {
          setHover(false)
          setResume(true)
        }}
        onFocus={() => setFocus(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null))
            setFocus(false)
        }}
        {...(r.docId ? editableDoc({ id: r.docId }, "review") : {})}
      >
        <i className={s.staple} aria-hidden="true" />
        <svg
          className={`${s.doo} ${s.dooYellow} ${s.dooD3} ${s.crown}`}
          viewBox="0 0 62 46"
          filter={`url(#${mk})`}
          aria-hidden="true"
        >
          <path className={s.dooStroke} pathLength={1} d={CROWN_PATHS.b} />
          <path className={s.dooThin} pathLength={1} d={CROWN_PATHS.s} />
        </svg>
        <h2 className={s.heading}>
          <span data-write="" {...editable(block, "title")}>
            {block?.title?.trim() || "Co o nás říkají"}
          </span>
          <i className={s.dot} aria-hidden="true" data-write="pop" />
          <span className={s.chip} aria-hidden="true">
            Recenze
          </span>
        </h2>
        <div
          ref={slideRef}
          className={s.slide}
          role="group"
          aria-roledescription="slide"
          aria-label={`${ri + 1} z ${n}`}
        >
          <div key={`m${ri}`} className={`${s.meta} ${wipe ?? ""}`}>
            {r.avatar ? (
              // Fotka z CMS / Facebooku — libovolná doména, proto ne next/image.
              // eslint-disable-next-line @next/next/no-img-element
              <img className={s.avatar} src={r.avatar} alt="" width={30} height={30} loading="lazy" decoding="async" draggable={false} />
            ) : (
              <span className={`${s.avatar} ${s.initials}`} aria-hidden="true">
                {initials(r.name)}
              </span>
            )}
            <span className={s.name}>{r.name}</span>
            {r.facebook ? <span className={s.fb} role="img" aria-label="Facebook" /> : null}
            {r.demo ? <span className={s.demo}>ukázka</span> : null}
          </div>
          {/* Pevné místo pro text: čím delší recenze, tím menší písmo (useFitText). */}
          <div ref={fitRef} className={s.fit}>
            <div ref={fitInnerRef} className={s.fitInner}>
              <h3 key={`q${ri}`} className={`${s.quote} ${wipe ?? ""}`}>
                <span className={s.qm} aria-hidden="true">
                  „
                </span>
                {r.head ? `${r.head} ` : null}
                <mark>{r.mark}</mark>
              </h3>
              <p key={`x${ri}`} className={`${s.excerpt} ${wipe ?? ""}`} data-fit-clamp="">
                {r.excerpt}
              </p>
            </div>
          </div>
        </div>
        <button
          type="button"
          className={s.cta}
          aria-haspopup="dialog"
          onClick={() => {
            setDlgI(ri)
            setOpen(true)
          }}
        >
          <span {...editable(block, itemFieldPath(block, "cta") ?? "")}>
            {itemText(block, "cta", "Celá recenze")}
          </span>
          <em aria-hidden="true">→</em>
        </button>
        <div className={s.side}>
          <div className={s.stamp}>
            <b key={`b${ri}`} className={wipe}>
              {r.stampBig}
            </b>
            <small>{r.stampSmall}</small>
          </div>
          {n > 1 ? (
            <div className={s.nav}>
              <span className={s.count} aria-label={`Recenze ${ri + 1} z ${n}`}>
                {pad(ri + 1)} / {pad(n)}
              </span>
              <button
                type="button"
                className={s.arrow}
                aria-label="Předchozí recenze"
                onClick={() => go(-1)}
              >
                ←
              </button>
              <button
                type="button"
                className={s.arrow}
                aria-label="Další recenze"
                onClick={() => go(1)}
              >
                →
              </button>
            </div>
          ) : (
            <span />
          )}
        </div>
        {/* Kdy přijde další recenze (stojí pod myší, ve fokusu, mimo obraz). */}
        {!reduced && n > 1 ? (
          <i
            key={`t${ri}`}
            className={s.timer}
            style={{ animationDuration: `${resume ? RESUME_MS : NEXT_MS}ms` }}
            aria-hidden="true"
          />
        ) : null}
      </article>

      <dialog
        ref={dlgRef}
        className={s.dialog}
        aria-labelledby={titleId}
        data-lenis-prevent=""
        onClose={() => setOpen(false)}
        onClick={(e) => {
          if (e.target === e.currentTarget) setOpen(false)
        }}
      >
        <div className={s.dialogCard}>
          <button
            type="button"
            className={s.close}
            onClick={() => setOpen(false)}
          >
            Zavřít ✕
          </button>
          <span className={s.chip}>Recenze</span>
          <h3 id={titleId} className={s.dialogQuote}>
            {d.head ? `${d.head} ` : null}
            <mark>{d.mark}</mark>
          </h3>
          <p className={s.dialogText}>{d.full}</p>
          <div className={s.who}>{d.who}</div>
        </div>
      </dialog>
    </div>
  )
}
