"use client"

import Image from "next/image"
import type { CSSProperties, ReactNode } from "react"

import LocalizedClientLink from "@modules/common/components/localized-client-link"

import type { CardBox, CardKind } from "./layout"
import { unit } from "./layout"
import s from "./style.module.scss"

/** Karta výpisu, připravená na serveru (`index.tsx`). */
export type CardVM = {
  slug: string
  href: string
  title: string
  perex: string
  /** Kategorie (blog) — u akce se místo ní píše „Akce". */
  category: string
  event: { time: string; city: string; spot: string; place: string; stamp: { date: string; dow: string } } | null
  readMinutes: number
  image: { url: string; alt: string }
}

export type CardLabels = {
  read: ReactNode
  join: ReactNode
  event: ReactNode
  minutes: (n: number) => string
}

const KIND_CLASS: Record<CardKind, string> = { wide: s.wide, tall: s.tall, "cta-top": s.ctaTop }

export default function Card({
  card,
  kind,
  index,
  box,
  refUnits,
  labels,
  priority,
}: {
  card: CardVM
  kind: CardKind
  index: number
  box: CardBox
  refUnits: boolean
  labels: CardLabels
  priority: boolean
}) {
  const u = (v: number) => unit(v, refUnits)
  const vars = {
    "--x": u(box.x),
    "--y": u(box.y),
    "--w": u(box.w),
    "--h": u(box.h),
    "--pad": u(box.pad),
    "--gap": u(box.gap),
    "--fs": u(box.fs),
    "--stamp-fs": u(box.stampFs),
    "--cta-fs": u(box.ctaFs),
    "--cta-py": u(box.ctaPadY),
    "--cta-px": u(box.ctaPadX),
  } as CSSProperties
  const ev = card.event

  const meta = (
    <div className={s.meta}>
      <span className={ev ? s.chipEv : s.chipBl}>{ev ? labels.event : card.category}</span>
      <span className={s.m}>{ev ? `${ev.time} · ${ev.spot}` : labels.minutes(card.readMinutes)}</span>
    </div>
  )
  const head = (
    <h2 className={s.t} data-title>
      <LocalizedClientLink href={card.href} className={s.hit}>
        {card.title}
      </LocalizedClientLink>
    </h2>
  )
  const ex = (
    <p className={s.ex} data-ex>
      {ev ? `${ev.place} — ` : ""}
      {card.perex}
    </p>
  )
  const cta = (
    <span className={s.cta} aria-hidden="true">
      <b>{ev ? labels.join : labels.read}</b>
      <em>→</em>
    </span>
  )
  const sizes = "(orientation: portrait) and (max-width: 599px) 80vw, 36vw"
  const img = (
    <div className={s.img} data-img>
      <div className={s.ph}>
        <Image src={card.image.url} alt={card.image.alt} fill sizes={sizes} priority={priority} />
      </div>
      <div className={s.duo} aria-hidden="true">
        <Image src={card.image.url} alt="" fill sizes={sizes} />
      </div>
      <div className={s.gl} aria-hidden="true">
        <Image src={card.image.url} alt="" fill sizes={sizes} />
      </div>
      {ev ? (
        <div className={s.stamp}>
          <b>{ev.stamp.date}</b>
          <small>
            {ev.stamp.dow} · {ev.city}
          </small>
        </div>
      ) : null}
    </div>
  )

  return (
    <article
      className={`${s.card} ${KIND_CLASS[kind]}`}
      data-card
      data-kind={kind}
      data-side={index % 2 ? "r" : "l"}
      data-ex={box.ex ? "1" : "0"}
      style={vars}
    >
      {kind === "wide" ? (
        <>
          <div className={s.txt} data-txt>
            {meta}
            {head}
            {ex}
            {cta}
          </div>
          {img}
        </>
      ) : kind === "tall" ? (
        <>
          {img}
          {meta}
          {head}
          {cta}
        </>
      ) : (
        <>
          {cta}
          {meta}
          {head}
          {img}
        </>
      )}
    </article>
  )
}
