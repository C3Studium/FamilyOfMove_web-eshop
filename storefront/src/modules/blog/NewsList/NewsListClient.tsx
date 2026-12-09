"use client"

import type { CSSProperties } from "react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { fillPlaceholders, itemText, paragraphs } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useGate } from "@/motion/LoadProvider"
import { usePerformance } from "@/providers/PerformanceProvider"

import { ed, item, title } from "../shared/edit"
import Card, { type CardLabels, type CardVM } from "./Card"
import { cardKind, unit } from "./layout"
import Newsletter from "./Newsletter"
import s from "./style.module.scss"
import { fitCards, useBlockEngine, useNewsLayout } from "./useBlockEngine"

export type NewsListBlocks = {
  uvod?: CopyBlock
  karty?: CopyBlock
  vypis?: CopyBlock
  prazdne?: CopyBlock
  newsletter?: CopyBlock
}

type Props = {
  cards: CardVM[]
  blocks: NewsListBlocks
  /** Aktivní filtr z adresy (`?kategorie=` / `?stitek=`). */
  filter: { kind: "kategorie" | "stitek"; label: string } | null
  pager: { page: number; pages: number; prev: string | null; next: string | null }
}

/** Kolik bloků má úvodní sekce s nadpisem (prototyp: 4, zbytek je archiv). */
const HERO_N = 4

/** Názvy triků nad míčkem (dekorace, jako počítadlo v preloaderu). */
const TRICKS: Record<string, string> = {
  seskok: "seskok",
  kocka: "kočka",
  beh: "běh po zdi",
  vyskok: "výskok",
  skok: "skok",
  dopad: "dopad",
  kotoul: "kotoul",
  preskok: "přeskok",
  presny: "přesný skok",
}

export default function NewsListClient({ cards, blocks, filter, pager }: Props) {
  useEditRerender()
  const reduced = useSiteReducedMotion()
  const { heavy } = usePerformance()
  const { go } = useGate()
  const full = heavy && !reduced

  const { uvod, karty, vypis, prazdne } = blocks
  const head = title(uvod, "Aktuality")
  const word = head.text.toLocaleUpperCase("cs")

  const groups = useMemo(() => [cards.slice(0, HERO_N), cards.slice(HERO_N)].filter((g) => g.length), [cards])
  const counts = useMemo(() => groups.map((g) => g.length), [groups])

  const stageRef = useRef<HTMLDivElement>(null)
  const sectionsRef = useRef<(HTMLElement | null)[]>([])
  const bgsRef = useRef<(SVGSVGElement | null)[]>([])
  const wordsRef = useRef<(HTMLElement | null)[]>([])
  const typeRef = useRef<SVGSVGElement>(null)
  const wsvgRef = useRef<SVGSVGElement>(null)
  const ovRef = useRef<SVGSVGElement>(null)
  const fxRef = useRef<HTMLCanvasElement>(null)
  const vhRef = useRef<HTMLDivElement>(null)

  const { layout, ref: refUnits } = useNewsLayout(stageRef, counts)
  const [run, setRun] = useState(false)
  const onRun = useCallback((on: boolean) => setRun(on), [])

  // dorovnání textu po každém rozložení a znovu, až dorazí písma
  useLayoutEffect(() => {
    if (stageRef.current) fitCards(stageRef.current)
  }, [layout])
  useEffect(() => {
    let live = true
    document.fonts?.ready.then(() => {
      if (live && stageRef.current) fitCards(stageRef.current)
    })
    return () => {
      live = false
    }
  }, [layout])

  const labelUvod = itemText(uvod, "popisek", "Aktuality — akce / blog").toLocaleUpperCase("cs")
  const labelArchiv = itemText(uvod, "archiv", "Archiv — 2026 / 2027").toLocaleUpperCase("cs")
  const footer = itemText(uvod, "paticka", "Family of Move").toLocaleUpperCase("cs")

  useBlockEngine(
    {
      stage: stageRef,
      sections: sectionsRef,
      bgs: bgsRef,
      words: wordsRef,
      type: typeRef,
      wsvg: wsvgRef,
      ov: ovRef,
      fx: fxRef,
      vh: vhRef,
    },
    {
      layout,
      ready: go && cards.length > 0,
      full,
      word,
      labels: [labelUvod, labelArchiv],
      footer,
      tricks: TRICKS,
      bgCls: { bob: s.bob, step: s.step, spin: s.spin, wave: s.wave, tick: s.tick },
      cls: { lbl: s.lbl, tw: s.tw },
      onRun,
    }
  )

  /* ------------------------------------------------------------- texty -- */
  const read = item(karty, "cist", "Číst článek")
  const join = item(karty, "prihlasit", "Přihlásit se")
  const evLabel = item(karty, "akce", "Akce")
  const minutes = itemText(karty, "cteni", "{min} min čtení")
  const labels: CardLabels = {
    read: <span {...read.attrs}>{read.text}</span>,
    join: <span {...join.attrs}>{join.text}</span>,
    event: <span {...evLabel.attrs}>{evLabel.text}</span>,
    minutes: (n) => fillPlaceholders(minutes, { min: String(n) }),
  }

  const filterLabel = item(vypis, filter?.kind === "stitek" ? "stitek" : "filtr", filter?.kind === "stitek" ? "Štítek" : "Kategorie")
  const clear = item(vypis, "zrusit", "Zobrazit vše")
  const newer = item(vypis, "novejsi", "← Novější")
  const older = item(vypis, "starsi", "Starší →")
  const pageOf = fillPlaceholders(itemText(vypis, "strana", "Strana {n} z {pocet}"), {
    n: String(pager.page),
    pocet: String(pager.pages),
  })

  const u = (v: number) => unit(v, refUnits)
  const wordStyle = (i: number): CSSProperties => {
    const w = layout.sections[i]?.word
    return w ? ({ "--wl": u(w.left), "--wt": u(w.top), "--wfs": u(w.fs) } as CSSProperties) : {}
  }

  return (
    <div className={s.page} data-fom-page="aktuality" data-go={go ? "1" : "0"}>
      <div ref={vhRef} className={s.vhProbe} aria-hidden="true" />
      {full ? <canvas ref={fxRef} className={s.fx} aria-hidden="true" /> : null}

      <div ref={stageRef} className={s.stage} data-run={run ? "1" : "0"} data-static={full ? "0" : "1"}>
        {groups.length === 0 ? (
          <section className={`${s.section} ${s.first}`}>
            <h1 className={s.word} {...head.attrs}>
              <span>{head.text}</span>
            </h1>
          </section>
        ) : null}
        {groups.map((group, si) => {
          const sec = layout.sections[si]
          return (
            <section
              key={si}
              ref={(el) => {
                sectionsRef.current[si] = el
              }}
              className={`${s.section} ${si === 0 ? s.first : s.archive}`}
              style={sec ? ({ "--sec-h": u(sec.h) } as CSSProperties) : undefined}
              aria-label={si === 0 ? undefined : labelArchiv}
            >
              <svg
                ref={(el) => {
                  bgsRef.current[si] = el
                }}
                className={s.bg}
                aria-hidden="true"
              />
              {si === 0 ? (
                <h1
                  ref={(el) => {
                    wordsRef.current[0] = el
                  }}
                  className={s.word}
                  style={wordStyle(0)}
                  {...head.attrs}
                >
                  <span>{head.text}</span>
                </h1>
              ) : null}
              {group.map((card, j) => {
                const box = sec?.cards[j]
                if (!box) return null
                return (
                  <Card
                    key={card.slug}
                    card={card}
                    kind={cardKind(j, group.length)}
                    index={j}
                    box={box}
                    refUnits={refUnits}
                    labels={labels}
                    priority={si === 0 && j < 2}
                  />
                )
              })}
              {si === 1 ? (
                <div
                  ref={(el) => {
                    wordsRef.current[1] = el
                  }}
                  className={`${s.word} ${s.wordEnd}`}
                  style={wordStyle(1)}
                  aria-hidden="true"
                >
                  <span>{head.text}</span>
                </div>
              ) : null}
            </section>
          )
        })}
        <svg ref={typeRef} className={s.pType} aria-hidden="true" />
        <svg ref={wsvgRef} className={s.pWord} aria-hidden="true" />
        <svg ref={ovRef} className={s.pOv} aria-hidden="true" />
      </div>

      {filter ? (
        <p className={s.filter}>
          <span {...filterLabel.attrs}>{filterLabel.text}</span>: <b>{filter.label}</b>{" "}
          <LocalizedClientLink href="/aktuality" className={s.lnk}>
            <span {...clear.attrs}>{clear.text}</span>
          </LocalizedClientLink>
        </p>
      ) : null}

      {cards.length === 0 ? <Empty block={prazdne} /> : null}

      {pager.pages > 1 ? (
        <nav className={s.pager} aria-label={pageOf}>
          {pager.prev ? (
            <LocalizedClientLink href={pager.prev} className={s.pgBtn} rel="prev">
              <span {...newer.attrs}>{newer.text}</span>
            </LocalizedClientLink>
          ) : (
            <span />
          )}
          <span className={s.pgOf}>{pageOf}</span>
          {pager.next ? (
            <LocalizedClientLink href={pager.next} className={s.pgBtn} rel="next">
              <span {...older.attrs}>{older.text}</span>
            </LocalizedClientLink>
          ) : (
            <span />
          )}
        </nav>
      ) : null}

      <Newsletter block={blocks.newsletter} />
    </div>
  )
}

/** Prázdný výpis (filtr bez výsledku nebo zatím žádný článek). */
function Empty({ block }: { block?: CopyBlock }) {
  const head = title(block, "Tady zatím nic není")
  const body = paragraphs(block)[0]?.trim() || "V téhle kategorii zatím nemáme žádný článek. Mrkni na ostatní."
  const link = item(block, "odkaz", "Všechny aktuality")
  return (
    <div className={s.empty}>
      <h2 {...head.attrs}>{head.text}</h2>
      <p {...(paragraphs(block)[0] ? ed(block, "body") : {})}>{body}</p>
      <LocalizedClientLink href="/aktuality" className={s.emptyCta}>
        <span {...link.attrs}>{link.text}</span> <em>→</em>
      </LocalizedClientLink>
    </div>
  )
}
