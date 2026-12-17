"use client"

import Image from "next/image"
import type { CSSProperties, PointerEvent, ReactNode } from "react"

import LocalizedClientLink from "@modules/common/components/localized-client-link"

import type { Activity, SpecKind } from "./data"
import { cardVars } from "./data"
import s from "./style.module.scss"

type Attrs = Record<string, string>

const ARROW = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4 12h15M13 6l6 6-6 6" />
  </svg>
)

const ICONS: Record<SpecKind, ReactNode> = {
  age: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c1-4.5 4.5-6.5 8-6.5s7 2 8 6.5" />
    </svg>
  ),
  when: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3.5" y="5" width="17" height="15" rx="1.5" />
      <path d="M3.5 10h17M8 3v4M16 3v4" />
    </svg>
  ),
  where: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 21s-6.5-6.2-6.5-11.2a6.5 6.5 0 0 1 13 0C18.5 14.8 12 21 12 21z" />
      <circle cx="12" cy="9.8" r="2.3" />
    </svg>
  ),
}

/** Odkaz uvnitř webu přes LocalizedClientLink, kotva a cizí adresa jako <a>. */
export function SmartLink({
  href,
  children,
  ...rest
}: {
  href: string
  children: ReactNode
  className?: string
  style?: CSSProperties
  [key: string]: unknown
}) {
  if (href.startsWith("/") && !href.startsWith("//")) {
    return (
      <LocalizedClientLink href={href} {...rest}>
        {children}
      </LocalizedClientLink>
    )
  }
  const external = /^https?:\/\//i.test(href)
  return (
    <a href={href} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})} {...rest}>
      {children}
    </a>
  )
}

type Props = {
  activity: Activity
  index: number
  current: boolean
  titleAttrs: Attrs
  descAttrs: Attrs
  imageAttrs: Attrs
  start?: { text: string; attrs: Attrs }
  onEnter: (index: number, event: PointerEvent<HTMLElement>) => void
  onLeave: (index: number) => void
}

/** Jedna karta (prototyp `cardHTML`, varianta v4). */
export default function ActivityCard({
  activity: a,
  index,
  current,
  titleAttrs,
  descAttrs,
  imageAttrs,
  start,
  onEnter,
  onLeave,
}: Props) {
  const style = { ...cardVars(index), "--oy0": a.oy, "--op": a.op } as CSSProperties

  return (
    <SmartLink
      href={a.href}
      className={s.card}
      style={style}
      draggable={false}
      data-card=""
      data-i={index}
      data-first={index === 0 ? "" : undefined}
      data-cur={current ? "" : undefined}
      data-activity={a.activity ?? undefined}
      aria-haspopup={a.activity ? "dialog" : undefined}
      onPointerEnter={(event: PointerEvent<HTMLElement>) => onEnter(index, event)}
      onPointerLeave={() => onLeave(index)}
    >
      <span className={s.ph} {...imageAttrs}>
        <Image
          src={a.img}
          alt={a.alt}
          fill
          sizes="(max-width: 599px) 70vw, (max-width: 999px) 48vw, 440px"
          draggable={false}
          data-flip={a.flip ? "" : undefined}
        />
        <canvas className={s.gl} aria-hidden="true" />
        <span className={s.dim} aria-hidden="true" />
      </span>

      <div className={s.strip}>
        <span className={s.no} aria-hidden="true">
          {a.no}
        </span>
        <h3 className={s.cardTitle} {...titleAttrs}>
          {a.title}
        </h3>
      </div>

      <div className={s.note}>
        <span className={s.tape} aria-hidden="true" />
        {(a.specs.length > 0 || a.price) && (
          <span className={s.det}>
            <span className={s.di}>
              {a.specs.length > 0 && (
                <span className={s.spec}>
                  {a.specs.map((spec) => (
                    <span key={spec.kind}>
                      {ICONS[spec.kind]}
                      {spec.text}
                    </span>
                  ))}
                </span>
              )}
              {a.price && <span className={s.mp}>{a.price}</span>}
            </span>
          </span>
        )}
        {/* Název znovu ručním písmem; čtečkám ho říká už nadpis karty (`h3`). */}
        <span className={s.name} aria-hidden="true">
          {a.title}
        </span>
        {a.desc && (
          <span className={s.ds} {...descAttrs}>
            {a.desc}
          </span>
        )}
        <span className={s.go}>
          <em className={s.g1}>Více</em>
          <em className={s.g2}>{a.cta}</em>
          <i>{ARROW}</i>
        </span>
      </div>

      {start && (
        <span className={s.start} {...start.attrs}>
          <span className={s.tape} aria-hidden="true" />
          {start.text}
        </span>
      )}
    </SmartLink>
  )
}
