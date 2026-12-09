"use client"

import { editable } from "@c3studium/valecms/edit"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import Image from "next/image"
import type { CSSProperties, FocusEvent, PointerEvent, ReactNode } from "react"
import { useCallback, useRef, useState } from "react"

import { useGlitchScope } from "@/motion/useGlitchScope"

import { CARD_TILT, CARD_TONES, SLOTS, tornRect, type Service } from "./data"
import s from "./style.module.scss"

type Props = {
  block: CopyBlock | null
  title: string
  foot: string[]
  services: Service[]
}

type Vars = CSSProperties & Record<`--${string}`, string>

/** Interní routa přes LocalizedClientLink, kotva a cizí adresa jako <a>. */
function ServiceLink({
  href,
  children,
  ...rest
}: {
  href: string
  children: ReactNode
  className?: string
  style?: CSSProperties
  "aria-label"?: string
  onPointerEnter?: (e: PointerEvent<HTMLAnchorElement>) => void
  onFocus?: () => void
  "data-glitch"?: "focus"
  "data-cursor"?: string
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
    <a href={href} {...rest} {...(external ? { target: "_blank", rel: "noopener" } : {})}>
      {children}
    </a>
  )
}

const Arrow = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 44 20" aria-hidden="true">
    <path d="M0 10h40M33 3l7 7-7 7" />
  </svg>
)

/** editable() jen tam, kde blok i cesta existují. */
const ed = (block: CopyBlock | null, field?: string) =>
  block && field ? editable(block, field) : {}

const plain = (title: string) => title.replace(/\s+/g, " ").trim()

/** Karty seznamu na telefonu — ořez je deterministický, spočítá se jednou. */
const cardClip = (i: number) => tornRect(11 + i * 7, 6)

export default function ServicesClient({ block, title, foot, services }: Props) {
  useEditRerender()
  const [hover, setHover] = useState(-1)
  /* Hierarchie glitchů: karta pod myší se rozpadne (focus), svislé „SLUŽBY"
     se ozve (echo), čísla rejstříku a šipka dozní (dust). */
  const rootRef = useRef<HTMLElement>(null)
  useGlitchScope(rootRef)
  const collage = services.slice(0, SLOTS.length)

  const path = (svc: Service, field: "value" | "note") =>
    svc.item === null ? undefined : `items.${svc.item}.${field}`

  const leaveStage = useCallback((e: FocusEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHover(-1)
  }, [])

  return (
    <section ref={rootRef} id="sluzby" className={s.root} aria-labelledby="sluzby-title">
      <div className={s.grain} aria-hidden="true" />

      <div className={s.side}>
        <i className={s.blob} aria-hidden="true" />
        <nav
          className={s.idx}
          aria-label={title}
          onMouseLeave={() => setHover(-1)}
          onBlur={leaveStage}
        >
          {collage.map((svc, i) => (
            <button
              key={svc.key + i}
              type="button"
              aria-pressed={hover === i}
              aria-label={plain(svc.title)}
              data-glitch="dust"
              onMouseEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onClick={() => setHover(i)}
            >
              {String(i + 1).padStart(2, "0")}
            </button>
          ))}
        </nav>
        <h2 id="sluzby-title" className={s.big} data-glitch="echo" {...ed(block, "title")}>
          {title}
        </h2>
        <div className={s.foot}>
          <p {...ed(block, block?.body ? "body" : undefined)}>
            {foot.map((line, i) => (
              <span key={i}>
                {line}
                {i < foot.length - 1 ? <br /> : null}
              </span>
            ))}
          </p>
          <svg viewBox="0 0 54 20" aria-hidden="true" data-glitch="dust">
            <path d="M0 10h50M42 3l8 7-8 7" />
          </svg>
        </div>
      </div>

      {/* Koláž — počítač a tablet na šířku */}
      <div
        className={`${s.stage} ${hover >= 0 ? s.hasOn : ""}`}
        onPointerLeave={() => setHover(-1)}
        onBlur={leaveStage}
      >
        {collage.map((svc, si) => {
          const slot = SLOTS[si]
          return (
            <ServiceLink
              key={svc.key + si}
              href={svc.href}
              className={`${s.svc} ${hover === si ? s.on : ""} ${slot.tone === "yellow" ? s.yellowSvc : ""}`}
              aria-label={plain(svc.title)}
              data-glitch="focus"
              data-cursor="detail"
              onPointerEnter={(e) => {
                if (e.pointerType === "mouse") setHover(si)
              }}
              onFocus={() => setHover(si)}
            >
              {slot.panels.map((panel, j) => {
                const toneClass =
                  panel.kind === "p" ? (slot.tone === "black" ? s.black : s.photo) : s[slot.tone]
                return (
                  <div className={s.pan} key={j} data-glitch-part>
                    <div className={`${s.pc} ${toneClass}`} style={{ "--cp": panel.clip } as Vars}>
                      {panel.kind === "p" ? (
                        <>
                          <span className={s.phBox} style={panel.box}>
                            <Image
                              src={svc.photo}
                              alt=""
                              fill
                              sizes="34vw"
                              className={`${s.ph} ${slot.warm ? s.warm : ""}`}
                            />
                          </span>
                          {slot.tone === "black" ? (
                            <i className={s.fade} style={{ "--fx": panel.fade } as Vars} />
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  </div>
                )
              })}
              <div
                className={`${s.ct} ${slot.tone === "black" ? s.light : ""}`}
                style={
                  {
                    "--cl": slot.text.left,
                    "--ctop": slot.text.top,
                    "--cw": slot.text.width,
                  } as Vars
                }
              >
                <h3>
                  <span {...ed(block, path(svc, "value"))}>{svc.title}</span>
                  <svg className={s.ul} viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
                    <path pathLength={1} d="M2 7 C 30 3, 70 3, 98 5" />
                  </svg>
                </h3>
                <p {...ed(block, path(svc, "note"))}>{svc.text}</p>
                <Arrow className={s.go} />
              </div>
            </ServiceLink>
          )
        })}
      </div>

      {/* Seznam natržených karet — telefon a tablet na výšku */}
      <div className={s.mlist}>
        {services.map((svc, i) => (
          <ServiceLink
            key={svc.key + i}
            href={svc.href}
            className={`${s.mc} ${s[CARD_TONES[i % CARD_TONES.length]]}`}
            style={
              {
                "--mt": cardClip(i),
                "--mr": `${CARD_TILT[i % CARD_TILT.length]}deg`,
              } as Vars
            }
          >
            <div className={s.tx}>
              <h3 {...ed(block, path(svc, "value"))}>{svc.title}</h3>
              <p {...ed(block, path(svc, "note"))}>{svc.text}</p>
              <Arrow />
            </div>
            <span className={s.mimg}>
              <Image
                src={svc.photo}
                alt=""
                fill
                sizes="(orientation: landscape) 22vw, (min-width: 600px) 40vw, 42vw"
              />
            </span>
          </ServiceLink>
        ))}
      </div>
    </section>
  )
}
