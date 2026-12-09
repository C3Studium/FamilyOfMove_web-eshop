"use client"

/**
 * Pravá lišta rychlého vstupu — pět dlaždic.
 *
 * Desktop: vodorovné dlaždice s fotkou zprava, najetí / fokus / klávesa 1–5
 * dlaždici „vytrhne" z lišty: přes ni se plácne lepicí páska a odtrhne se,
 * pod ní fotka v plných barvách (tape.ts) a pixelový glitch na canvasu.
 * Tablet a telefon: svislá lišta vpravo, názvy svisle (prototyp
 * 11-telefon-a-tablet/main).
 *
 * Logika aktivace a glitche žije v `HeroClient`; tady je jen značkování.
 */

import { editable } from "@c3studium/valecms/edit"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { itemFieldPath } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { palette } from "@/styles/palette.generated"
import Image from "next/image"
import type { CSSProperties, MouseEvent, PointerEvent, ReactNode, Ref } from "react"
import { useId } from "react"

import type { TileKey } from "./data"
import s from "./rail.module.scss"

export type RailTile = {
  k: TileKey
  name: string
  note: string
  href: string
  photo: string
  /** Index položky v bloku (pro `editable`), nebo null = text z kódu. */
  item: number | null
  torn: string
  flat: string
}

type Props = {
  block: CopyBlock | null
  tiles: RailTile[]
  title: string
  titleShort: string
  /** Vracející se návštěvník — jiný titulek a štítek „Naposledy". */
  returning: boolean
  titleReturning: string
  keysLabel: string
  lastLabel: string
  last: TileKey
  active: number
  intro: boolean
  ready: boolean
  glitch: boolean
  tileRef(i: number): Ref<HTMLAnchorElement>
  canvasRef(i: number): Ref<HTMLCanvasElement>
  imgRef(i: number): Ref<HTMLImageElement>
  tilesRef: Ref<HTMLDivElement>
  onTileEnter(i: number, e: PointerEvent): void
  onTileFocus(i: number): void
  onTileBlur(): void
  onTileClick(i: number, e: MouseEvent<HTMLAnchorElement>): void
  onRailLeave(e: PointerEvent): void
}

const ed = (block: CopyBlock | null, path: string | undefined) =>
  path && block ? editable(block, path) : {}

function TileLink({
  href,
  children,
  ...rest
}: {
  href: string
  children: ReactNode
  [x: string]: any
}) {
  // Kotvy na úvodní stránce jsou obyčejné <a> (posun řeší `onTileClick`),
  // stránky webu jdou přes LocalizedClientLink (přidá /cz).
  if (href.startsWith("/")) {
    return (
      <LocalizedClientLink href={href} {...rest}>
        {children}
      </LocalizedClientLink>
    )
  }
  return (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}

export default function Rail({
  block,
  tiles,
  title,
  titleShort,
  returning,
  titleReturning,
  keysLabel,
  lastLabel,
  last,
  active,
  intro,
  ready,
  glitch,
  tileRef,
  canvasRef,
  imgRef,
  tilesRef,
  onTileEnter,
  onTileFocus,
  onTileBlur,
  onTileClick,
  onRailLeave,
}: Props) {
  useEditRerender()
  const filterId = "hspr" + useId().replace(/[^a-zA-Z0-9_-]/g, "")

  const titleEdit = returning ? ed(block, "headline") : ed(block, "title")

  return (
    <nav
      className={s.rail}
      aria-label="Rychlý vstup do sekcí"
      data-intro={intro || undefined}
      data-ready={ready || undefined}
      data-ret={returning || undefined}
      onPointerLeave={onRailLeave}
    >
      <div className={s.grain} aria-hidden="true" />
      <div className={s.head}>
        <svg className={s.spray} viewBox="0 0 120 14" aria-hidden="true">
          <defs>
            <filter id={filterId} x="-20%" y="-80%" width="140%" height="260%">
              <feTurbulence type="fractalNoise" baseFrequency="1.1" numOctaves={2} seed={3} />
              <feDisplacementMap in="SourceGraphic" scale={3.5} />
              <feGaussianBlur stdDeviation={0.7} />
            </filter>
          </defs>
          <path
            d="M3 9 C 30 6, 70 5, 104 7 l 8 -3"
            fill="none"
            stroke={palette.fomBall}
            strokeWidth={3.6}
            strokeLinecap="round"
            filter={`url(#${filterId})`}
            opacity={0.9}
          />
        </svg>
        <b className={s.title}>
          <span className={s.titleLong} {...titleEdit}>
            {returning ? titleReturning : title}
          </span>
          <span className={s.titleShort} aria-hidden="true">
            {titleShort}
          </span>
        </b>
        <span className={s.keys} aria-hidden="true">
          <span {...ed(block, itemFieldPath(block ?? undefined, "klavesy"))}>{keysLabel}</span>{" "}
          <kbd>1</kbd>–<kbd>5</kbd>
        </span>
      </div>

      <div className={s.tiles} ref={tilesRef}>
        {tiles.map((t, i) => {
          const style = { "--tt": t.torn, "--tr": t.flat } as CSSProperties
          return (
            <TileLink
              key={t.k}
              href={t.href}
              ref={tileRef(i)}
              className={s.tile}
              style={style}
              data-k={t.k}
              data-cursor="vstup →"
              data-on={active === i || undefined}
              data-was={returning && last === t.k ? true : undefined}
              aria-keyshortcuts={String(i + 1)}
              onPointerEnter={(e: PointerEvent) => onTileEnter(i, e)}
              onFocus={() => onTileFocus(i)}
              onBlur={onTileBlur}
              onClick={(e: MouseEvent<HTMLAnchorElement>) => onTileClick(i, e)}
            >
              <i className={s.bg} aria-hidden="true" />
              <span className={s.ph} aria-hidden="true">
                <span className={s.zz}>
                  <Image
                    ref={imgRef(i)}
                    src={t.photo}
                    alt=""
                    fill
                    sizes="(orientation: landscape) and (min-width: 900px) 390px, 180px"
                    className={s.img}
                    {...ed(block, `gallery.${i}`)}
                  />
                  {glitch ? <canvas ref={canvasRef(i)} className={s.canvas} /> : null}
                </span>
              </span>
              <i className={s.scrim} aria-hidden="true" />
              <span className={s.txt}>
                <span className={s.no} aria-hidden="true">
                  <i className={s.pin} />0{i + 1}
                </span>
                <span className={s.ti} {...ed(block, t.item === null ? undefined : `items.${t.item}.value`)}>
                  {t.name}
                </span>
                <span className={s.st} {...ed(block, t.item === null ? undefined : `items.${t.item}.note`)}>
                  {t.note}
                </span>
              </span>
              {/* Lepicí páska při najetí (tape.ts) — přes text, pod tlačítky. */}
              <i className={s.tape} data-tape="" aria-hidden="true" />
              <i className={s.lip} data-tape-lip="" aria-hidden="true" />
              <span
                className={s.last}
                aria-hidden={returning && last === t.k ? undefined : true}
                {...ed(block, itemFieldPath(block ?? undefined, "naposledy"))}
              >
                {lastLabel}
              </span>
              <span className={s.key} aria-hidden="true">
                {i + 1}
              </span>
              <span className={s.go} aria-hidden="true">
                <svg viewBox="0 0 12 12">
                  <path className={s.goH} d="M1 6h10" />
                  <path className={s.goV} d="M6 1v10" />
                  <path className={s.goA} d="M7 2l4 4-4 4" />
                </svg>
              </span>
            </TileLink>
          )
        })}
      </div>
    </nav>
  )
}
