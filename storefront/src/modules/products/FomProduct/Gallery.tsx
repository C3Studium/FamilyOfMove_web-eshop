"use client"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { usePerformance } from "@/providers/PerformanceProvider"
import Image from "next/image"
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react"

import { copyOf } from "./copy"
import { glitchLayers, type GlitchOptions } from "./glitch"
import Lightbox from "./Lightbox"
import { pad2, type Shot } from "./shared"
import { figureEdges, tornNote } from "./torn"
import FomMark from "./Mark"
import s from "./gallery.module.scss"

type FigKind = "photo" | "cut" | "detail" | "empty"
type Fig = { kind: FigKind; shot: number }

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ")

function ZoomIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="M15.5 15.5 21 21M10.5 7.5v6M7.5 10.5h6" />
    </svg>
  )
}

/**
 * Galerie (prototyp 05-produkt, prostřední sloupec): fotky pod sebou s lepicí
 * lištou náhledů, na telefonu vodorovný pás se snapováním a náhledy pod ním.
 *
 * Fotky jsou z Medusy. Výřez s průhledností (PNG) dostane list „f2" — žlutý
 * papír s betonem, obří slovo za ním, šipka a poznámka; fotka přes celou
 * plochu list „f1" — tmavý, žlutý nádech, vinětace, záznamové popisky
 * a časový kód. Jediný výřez dostane ještě detail (přiblížený výřez, „f3"),
 * ať galerie nestojí na jediném listu. Výrobek bez fotek kreslí značku FoM.
 */
export default function Gallery({
  shots,
  word,
  revealed,
  hot,
  burst,
  block,
  detailNote,
}: {
  shots: Shot[]
  /** Obří slovo za výřezem (první slovo názvu). */
  word: string
  /** Vjezd listů (po preloaderu). */
  revealed: boolean
  /** Najetí na „Do košíku" — slovo se vyplní, fotka se přiblíží. */
  hot: boolean
  /** Každá změna = záblesk všech fotek (změna barvy, najetí na tlačítko). */
  burst: number
  block?: CopyBlock
  /** Poznámka u výřezu z výrobku (`metadata.detail_note`), jinak ze Studia. */
  detailNote?: string | null
}) {
  useEditRerender()
  const { t, ed } = copyOf(block)
  const reduced = useSiteReducedMotion()
  const { heavy } = usePerformance()
  const live = !reduced

  const figs = useMemo<Fig[]>(() => {
    if (!shots.length) return [{ kind: "empty", shot: -1 }]
    const list: Fig[] = shots.map((shot, i) => ({ kind: shot.cut ? "cut" : "photo", shot: i }))
    /* Prototyp: nahoře filmový záběr (fotka na postavě), pod ním žlutý výřez
       „02". Když je hlavní fotka výřez, první fotku přes celou plochu
       předsuneme. */
    const photoAt = list.findIndex((fig) => fig.kind === "photo")
    if (photoAt > 0 && list[0].kind === "cut") list.unshift(...list.splice(photoAt, 1))
    if (shots.length === 1 && shots[0].cut) list.push({ kind: "detail", shot: 0 })
    return list
  }, [shots])
  const total = figs.length
  const sayAt = figs.findIndex((f) => f.kind === "photo" || f.kind === "detail")
  const markAt = figs.findIndex((f) => f.kind === "cut" || f.kind === "empty")
  const clockAt = figs.findIndex((f) => f.kind === "photo")

  const galRef = useRef<HTMLDivElement>(null)
  const figRefs = useRef<(HTMLElement | null)[]>([])
  const layerRefs = useRef<(HTMLElement | null)[][]>([])
  const running = useRef<boolean[]>([])
  const visible = useRef<boolean[]>([])
  const busy = useRef<boolean[]>([])
  const wordRef = useRef<HTMLSpanElement>(null)
  const clockRef = useRef<HTMLDivElement>(null)

  const [active, setActive] = useState(0)
  const [lightbox, setLightbox] = useState<number | null>(null)

  /* ── glitch ─────────────────────────────────────────────── */
  const fire = useCallback(
    (i: number, options?: GlitchOptions) => {
      if (!live || running.current[i]) return
      const layers = layerRefs.current[i]
      if (!layers?.length) return
      running.current[i] = true
      glitchLayers(layers, options).then(() => {
        running.current[i] = false
      })
    },
    [live]
  )

  const firstBurst = useRef(burst)
  useEffect(() => {
    if (burst === firstBurst.current) return
    figs.forEach((_, i) => fire(i, hot ? { duration: 520, strength: 0.8 } : { duration: 380, strength: 0.6 }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [burst])

  /* Občasný tichý záblesk jedné viditelné fotky (prototyp: každé 4–8 s). */
  useEffect(() => {
    if (!live || !heavy) return
    let timer = 0
    const tick = () => {
      timer = window.setTimeout(() => {
        const pool = figs.map((_, i) => i).filter((i) => visible.current[i] && !busy.current[i])
        if (pool.length && !document.hidden) fire(pool[(Math.random() * pool.length) | 0], { duration: 260, strength: 0.4 })
        tick()
      }, 4000 + Math.random() * 4000)
    }
    tick()
    return () => window.clearTimeout(timer)
  }, [live, heavy, figs, fire])

  /* ── aktivní náhled podle polohy (prototyp `gio`) ─────────── */
  useEffect(() => {
    const ratios = new Map<Element, number>()
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          ratios.set(entry.target, entry.intersectionRatio)
          const i = figRefs.current.indexOf(entry.target as HTMLElement)
          if (i >= 0) visible.current[i] = entry.intersectionRatio >= 0.2
        })
        let best = 0
        let bestIndex = 0
        figRefs.current.forEach((fig, i) => {
          const ratio = (fig && ratios.get(fig)) || 0
          if (ratio > best) {
            best = ratio
            bestIndex = i
          }
        })
        const gal = galRef.current
        const row = gal && getComputedStyle(gal).flexDirection === "row"
        if (best > 0 && !row) setActive(bestIndex)
      },
      { threshold: [0, 0.2, 0.25, 0.5, 0.75, 1] }
    )
    figRefs.current.forEach((fig) => fig && io.observe(fig))
    return () => io.disconnect()
  }, [figs])

  /* Vodorovný pás: aktivní list podle posunu pásu. Fotka vyšší než okno
   * (telefon na šířku) nepřekročí prahy výše, poměry by zůstaly staré. */
  useEffect(() => {
    const gal = galRef.current
    if (!gal) return
    let frame = 0
    const update = () => {
      frame = 0
      if (getComputedStyle(gal).flexDirection !== "row") return
      const mid = gal.scrollLeft + gal.clientWidth / 2
      let bestIndex = -1
      let bestDist = Infinity
      figRefs.current.forEach((fig, i) => {
        if (!fig) return
        const dist = Math.abs(fig.offsetLeft + fig.clientWidth / 2 - mid)
        if (dist < bestDist) {
          bestDist = dist
          bestIndex = i
        }
      })
      if (bestIndex >= 0) setActive(bestIndex)
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    gal.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      gal.removeEventListener("scroll", onScroll)
    }
  }, [figs])

  const goTo = (i: number) => {
    setActive(i)
    const fig = figRefs.current[i]
    const gal = galRef.current
    if (!fig || !gal) return
    const behavior: ScrollBehavior = reduced ? "auto" : "smooth"
    if (getComputedStyle(gal).flexDirection === "row") {
      gal.scrollTo({ left: fig.offsetLeft - (gal.clientWidth - fig.clientWidth) / 2, behavior })
    } else {
      const viewport = document.documentElement.clientHeight
      scrollWithLenis(fig, {
        offset: -Math.max(0, (viewport - fig.getBoundingClientRect().height) / 2),
        immediate: reduced,
      })
    }
  }

  /* ── obří slovo: na šířku listu (prototyp `fitWord`) + parallax ── */
  useEffect(() => {
    const el = wordRef.current
    const box = el?.parentElement
    if (!el || !box) return
    const fit = () => {
      el.style.setProperty("--wfs", "100px")
      const w = el.getBoundingClientRect().width
      if (!w) return
      el.style.setProperty("--wfs", `${((100 * box.getBoundingClientRect().width * 1.02) / w).toFixed(1)}px`)
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(box)
    let cancelled = false
    document.fonts?.ready.then(() => !cancelled && fit())
    return () => {
      cancelled = true
      ro.disconnect()
    }
  }, [word, figs])

  useEffect(() => {
    const el = wordRef.current
    const fig = el?.closest("figure")
    if (!el || !fig || !live) return
    let frame = 0
    const update = () => {
      frame = 0
      const r = fig.getBoundingClientRect()
      const vh = document.documentElement.clientHeight || 1
      const p = (r.top + r.height / 2 - vh / 2) / vh
      el.style.setProperty("--wy", `${(p * -40).toFixed(1)}px`)
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("scroll", onScroll)
    }
  }, [live, figs])

  /* ── časový kód 24 snímků/s, jen když je fotka vidět ───────── */
  useEffect(() => {
    const el = clockRef.current
    if (!el || !live || !heavy) return
    let f = 0
    const id = window.setInterval(() => {
      if (document.hidden || !visible.current[clockAt]) return
      f++
      const sec = Math.floor(f / 24)
      el.textContent = `00:${pad2(Math.floor(sec / 60) % 60)}:${pad2(sec % 60)}:${pad2(f % 24)}`
    }, 1000 / 24)
    return () => window.clearInterval(id)
  }, [live, heavy, clockAt])

  const zoomLabel = t("zvetsit", "Zvětšit")
  const openShot = (fig: Fig) => {
    if (fig.shot >= 0) setLightbox(fig.shot)
  }

  /* Fotka se dvěma kopiemi pro glitch. */
  const art = (i: number, shot: Shot, sizes: string, priority: boolean) => (
    <>
      <Image src={shot.url} alt={shot.alt} fill sizes={sizes} priority={priority} className={s.base} />
      {[0, 1].map((k) => (
        <span
          key={k}
          className={cx(s.layer, k === 1 && s.tint)}
          aria-hidden="true"
          ref={(el) => {
            layerRefs.current[i] = layerRefs.current[i] ?? []
            layerRefs.current[i][k] = el
          }}
        >
          <Image src={shot.url} alt="" fill sizes={sizes} />
        </span>
      ))}
    </>
  )

  const sizes = "(min-width: 1200px) 40vw, (min-width: 750px) 55vw, 84vw"

  return (
    <div className={s.galwrap} data-in={revealed || undefined} data-hot={hot || undefined}>
      {total > 1 && (
        <nav className={s.thumbs} aria-label="Fotky produktu">
          {figs.map((fig, i) => {
            const shot = shots[fig.shot]
            return (
              <button
                key={i}
                type="button"
                className={s.thumb}
                data-kind={fig.kind}
                aria-current={i === active}
                aria-label={`Fotka ${i + 1}`}
                onClick={() => goTo(i)}
              >
                {shot ? <Image src={shot.url} alt="" fill sizes="72px" /> : <FomMark className={s.thumbMark} />}
              </button>
            )
          })}
          <span className={s.cnt}>
            {pad2(active + 1)} / {pad2(total)}
          </span>
        </nav>
      )}

      <div className={s.gal} ref={galRef} aria-label="Fotky produktu">
        {figs.map((fig, i) => {
          const shot = shots[fig.shot]
          const style = {
            "--dl": `${i === 1 ? 0.25 : 0.1}s`,
            ...figureEdges(i),
          } as CSSProperties
          const reel = `${pad2(i + 1)} / ${pad2(total)}`
          return (
            <figure
              key={`${fig.kind}-${fig.shot}-${i}`}
              ref={(el) => {
                figRefs.current[i] = el
              }}
              className={cx(s.fig, s[fig.kind])}
              style={style}
              onPointerEnter={() => {
                busy.current[i] = true
                fire(i, { duration: 460, strength: 0.7 })
              }}
              onPointerLeave={() => {
                busy.current[i] = false
              }}
            >
              <i className={s.shd} aria-hidden="true" />
              <div
                className={s.sheet}
                onClick={() => openShot(fig)}
                data-zoomable={fig.shot >= 0 || undefined}
              >
                {fig.kind === "photo" && shot && (
                  <>
                    <span className={s.cg}>{art(i, shot, sizes, i === 0)}</span>
                    <div className={s.ytint} aria-hidden="true" />
                    <div className={s.vig} aria-hidden="true" />
                    <div className={s.scan} aria-hidden="true" />
                    <div className={s.grain} aria-hidden="true" />
                    <div className={cx(s.reel, s.tl)} aria-hidden="true">
                      <i />
                      {t("rec", "REC · FoM merch")}
                    </div>
                    <div className={cx(s.reel, s.tr)} aria-hidden="true">
                      {reel}
                    </div>
                    {i === clockAt && (
                      <div className={cx(s.reel, s.br)} ref={clockRef} aria-hidden="true">
                        00:00:00:00
                      </div>
                    )}
                  </>
                )}

                {(fig.kind === "cut" || fig.kind === "empty") && (
                  <>
                    <span className={s.num} aria-hidden="true">
                      {pad2(i + 1)}
                    </span>
                    {i === markAt && (
                      <span className={s.word} ref={wordRef} aria-hidden="true">
                        {word}
                      </span>
                    )}
                    {shot ? (
                      <span className={cx(s.cg, s.cut)}>{art(i, shot, sizes, i === 0)}</span>
                    ) : (
                      <span className={cx(s.cut, s.empty)} role="img" aria-label="Fotka výrobku zatím chybí">
                        <FomMark className={s.mark} />
                      </span>
                    )}
                  </>
                )}

                {fig.kind === "detail" && shot && (
                  <>
                    <span className={cx(s.cg, s.zoomed)}>
                      {art(i, { ...shot, alt: `${shot.alt} — detail` }, sizes, false)}
                    </span>
                    <div className={s.grain} aria-hidden="true" />
                    <div className={cx(s.reel, s.tl)} aria-hidden="true">
                      <i />
                      {t("detail.stitek", "Detail")}
                    </div>
                    <div className={cx(s.reel, s.tr)} aria-hidden="true">
                      {reel}
                    </div>
                  </>
                )}
              </div>

              {(fig.kind === "photo" || fig.kind === "detail") && <i className={s.tp} aria-hidden="true" />}

              {i === sayAt && (
                <div className={cx(s.note, s.say)} style={{ "--nc": tornNote(300 + i) } as CSSProperties}>
                  <small {...ed("poznamka.stitek")}>{t("poznamka.stitek", "Na tréninku")}</small>
                  <span {...ed("poznamka.text")}>{t("poznamka.text", "Nošeno, prano, tvar drží.")}</span>
                </div>
              )}

              {i === markAt && fig.kind === "cut" && (
                <>
                  <svg className={s.arrow} viewBox="0 0 90 60" aria-hidden="true">
                    <path pathLength={1} d="M88 8 C 60 2, 30 10, 12 40 M 6 26 L 11 42 L 26 36" />
                  </svg>
                  <div className={cx(s.note, s.markNote)} style={{ "--nc": tornNote(310 + i) } as CSSProperties}>
                    <small {...ed("detail.stitek")}>{t("detail.stitek", "Detail")}</small>
                    {detailNote ? (
                      <span>{detailNote}</span>
                    ) : (
                      <span {...ed("detail.text")}>{t("detail.text", "Bílé logo na hrudi")}</span>
                    )}
                  </div>
                </>
              )}

              {fig.shot >= 0 && (
                <button
                  type="button"
                  className={s.zoom}
                  aria-label={`${zoomLabel} fotku ${i + 1}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    openShot(fig)
                  }}
                >
                  <ZoomIcon />
                  {zoomLabel}
                </button>
              )}
            </figure>
          )
        })}
      </div>

      <Lightbox
        shots={shots}
        index={lightbox}
        onClose={() => setLightbox(null)}
        onIndex={setLightbox}
        closeLabel={t("zavrit", "Zavřít")}
        hint={t("lightbox.napoveda", "Klikni pro přiblížení · táhni pro posun")}
      />
    </div>
  )
}
