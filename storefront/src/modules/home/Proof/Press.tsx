"use client"

import { editable } from "@c3studium/valecms/edit"
import Image from "next/image"
import { type CSSProperties, type Ref, type RefObject, useRef } from "react"

import useEditRerender from "@lib/hooks/use-edit-rerender"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import type { CopyBlock } from "@lib/util/site-copy"

import type { ProofClip, ProofSponsor } from "./data"
import { CROWN_PATHS, PRESS_TORN, YELLOW_TORN } from "./geometry"
import s from "./press.module.scss"
import { useLogoBelt } from "./useLogoBelt"

type Vars = CSSProperties & Record<`--${string}`, string>

const ed = (block: CopyBlock | undefined, path: string | undefined) => (path ? editable(block, path) : {})

type Props = {
  ref?: Ref<HTMLDivElement>
  /** Papír — míček na jeho horní hraně přistává. */
  sheetRef: RefObject<HTMLDivElement | null>
  block: CopyBlock | undefined
  clips: ProofClip[]
  /** Blok `index.sponzori` a loga z něj (`buildSponsors`). */
  sponsorBlock: CopyBlock | undefined
  sponsors: ProofSponsor[]
  sponsorsDemo: boolean
  /** Id filtru „fixa" z panelu. */
  mk: string
}

/**
 * 02 · Psali o nás + 02b · Naši sponzoři — dvě řady log na jednom papíře.
 *
 * Nahoře loga novin (každé vede na článek), pod nimi loga sponzorů. Řady jedou
 * proti sobě a při scrollu nahoru se obě otočí (useLogoBelt).
 */
export default function Press({ ref, sheetRef, block, clips, sponsorBlock, sponsors, sponsorsDemo, mk }: Props) {
  useEditRerender()

  const press: Tile[] = clips.map((clip, i) => ({
    src: clip.logo,
    alt: clip.logoAlt || clip.masthead,
    word: { kicker: clip.kicker, masthead: clip.masthead, path: clip.paths.masthead },
    href: clip.href,
    external: clip.external,
    label: `${clip.masthead}: ${clip.headline} — přečíst článek`,
    title: clip.headline,
    cursor: "čti!",
    key: `p${i}`,
  }))
  const spons: Tile[] = sponsors.map((sp, i) => ({
    src: sp.src,
    alt: sp.name,
    word: null,
    href: sp.href,
    external: true,
    label: `${sp.name || "Sponzor"} — web sponzora`,
    title: sp.name,
    cursor: undefined,
    key: `s${i}`,
  }))
  const pressDemo = clips.some((c) => c.demo)
  const sponsTitle = sponsorBlock?.title?.trim() || "Naši sponzoři"

  return (
    <div ref={ref} className={s.press}>
      <i className={s.yellow} style={{ "--ytorn": YELLOW_TORN } as Vars} aria-hidden="true" data-beat="yellow">
        <svg
          className={`${s.doo} ${s.dooInk} ${s.dooD2} ${s.crown}`}
          viewBox="0 0 62 46"
          filter={`url(#${mk})`}
        >
          <path className={s.dooStroke} pathLength={1} d={CROWN_PATHS.b} />
          <path className={s.dooThin} pathLength={1} d={CROWN_PATHS.s} />
        </svg>
      </i>
      <i className={`${s.tape} ${s.tapeA}`} aria-hidden="true" data-beat="tape" />
      <i className={`${s.tape} ${s.tapeB}`} aria-hidden="true" data-beat="tape" />
      <div className={s.shade} style={{ "--ptorn": PRESS_TORN } as Vars} aria-hidden="true" data-beat="sheet">
        <i />
      </div>
      <div ref={sheetRef} className={s.sheet} style={{ "--ptorn": PRESS_TORN } as Vars} data-beat="sheet">
        <section className={s.row}>
          {pressDemo ? <span className={s.tag}>ukázka</span> : null}
          <h2 className={s.title}>
            <span data-write="" {...editable(block, "title")}>
              {block?.title?.trim() || "Psali o nás"}
            </span>
            <i className={s.dot} aria-hidden="true" data-write="pop" />
          </h2>
          {press.length ? <Belt tiles={press} dir={1} block={block} kind="press" /> : null}
        </section>
        {spons.length ? (
          <section className={`${s.row} ${s.rowSpons}`} aria-label={sponsTitle}>
            {sponsorsDemo ? <span className={s.tag}>ukázka</span> : null}
            <h3 className={s.title}>
              <span {...editable(sponsorBlock, "title")}>{sponsTitle}</span>
              <i className={s.dot} aria-hidden="true" />
            </h3>
            <Belt tiles={spons} dir={-1} block={sponsorBlock} kind="spons" />
          </section>
        ) : null}
      </div>
    </div>
  )
}

type Tile = {
  /** Obrázek loga; `null` = jméno novin (word), nebo prázdné místo ukázky. */
  src: string | null
  alt: string
  /** Logo z písma — noviny bez nahraného loga. */
  word: { kicker: string; masthead: string; path?: string } | null
  href: string
  external: boolean
  label: string
  title: string
  cursor: string | undefined
  key: string
}

/** Aspoň tolik dlaždic v jedné sadě, ať řada nemá díry ani na širokém okně. */
const MIN_SET = 8
/** Kolikrát je sada v pásu (posun se točí v délce jedné). */
const COPIES = 3

/**
 * Jedna nekonečná řada log. Skutečné dlaždice jsou jen v první sadě; doplnění
 * a kopie jsou pro čtečky i klávesnici skryté.
 */
function Belt({
  tiles,
  dir,
  block,
  kind,
}: {
  tiles: Tile[]
  dir: 1 | -1
  block: CopyBlock | undefined
  kind: "press" | "spons"
}) {
  const deck = useRef<HTMLDivElement>(null)
  const belt = useRef<HTMLUListElement>(null)
  useLogoBelt(deck, belt, { dir, speed: kind === "press" ? 28 : 34 })

  const set: { tile: Tile; real: boolean }[] = []
  while (set.length < Math.max(MIN_SET, tiles.length)) {
    set.push({ tile: tiles[set.length % tiles.length], real: set.length < tiles.length })
  }

  return (
    <div ref={deck} className={s.deck}>
      <ul ref={belt} className={s.belt} data-copies={COPIES}>
        {Array.from({ length: COPIES }, (_, copy) =>
          set.map(({ tile, real }, i) => (
            <Logo
              key={`${copy}-${i}`}
              tile={tile}
              real={real && copy === 0}
              tilt={i % 3}
              kind={kind}
              block={block}
            />
          ))
        )}
      </ul>
    </div>
  )
}

function Logo({
  tile,
  real,
  tilt,
  kind,
  block,
}: {
  tile: Tile
  real: boolean
  tilt: number
  kind: "press" | "spons"
  block: CopyBlock | undefined
}) {
  const pic = tile.src ? (
    <Image src={tile.src} alt={real ? tile.alt : ""} fill quality={90} sizes="180px" />
  ) : tile.word ? (
    <span className={s.word}>
      {tile.word.kicker ? <small>{tile.word.kicker}</small> : null}
      <b {...(real ? ed(block, tile.word.path) : {})}>{tile.word.masthead}</b>
    </span>
  ) : (
    <span className={s.logoBlank}>logo</span>
  )

  const a11y = {
    "aria-label": real ? tile.label : undefined,
    title: real && tile.title ? tile.title : undefined,
    tabIndex: real ? undefined : -1,
    "data-cursor": tile.cursor,
  } as const

  const link = !tile.href ? (
    pic
  ) : tile.external ? (
    <a href={tile.href} target="_blank" rel="noopener noreferrer" {...a11y}>
      {pic}
    </a>
  ) : (
    // Článek v aktualitách (nebo jiná stránka webu) ve stejné kartě.
    <LocalizedClientLink href={tile.href} {...a11y}>
      {pic}
    </LocalizedClientLink>
  )

  const shown = real && (tile.src || tile.word)
  return (
    <li className={s.logo} data-kind={kind} data-tilt={tilt} aria-hidden={shown ? undefined : true}>
      {link}
    </li>
  )
}
