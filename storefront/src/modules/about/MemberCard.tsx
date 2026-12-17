"use client"

import Image from "next/image"
import type { CSSProperties } from "react"

import { IMAGE_SIZE, cutBox, torn, type Member } from "@modules/home/Team/data"

import { ABOUT } from "./copy"
import a from "./about.module.scss"

type Vars = CSSProperties & Record<`--${string}`, string | number>
type TeamMember = Omit<Member, "item">

const pad = (n: number) => String(n).padStart(2, "0")

/**
 * Karta člena = obrázek z okna člena týmu (TeamModal): natržený rám,
 * rozmazaná fotka, velké jméno, výřez postavy se stínem, pásky a žlutý
 * lísteček s číslem. Vrstvy mají hloubku (`translateZ`), takže se hlavní
 * karta v prstenci za myší rozloží; v ploché řadě leží na sobě.
 */
export default function MemberCard({
  member,
  index,
  total,
  onPress,
  onFocusCard,
  current,
}: {
  member: TeamMember
  index: number
  total: number
  onPress: (index: number) => void
  onFocusCard?: (index: number) => void
  current: boolean
}) {
  const cut = member.cut ? IMAGE_SIZE[member.cut] : undefined
  const box = cutBox(member.ar)
  const style = {
    "--ft": torn(index + 70, 2.2, 16),
    "--fi": torn(index + 90, 1.4, 16),
    "--nt": torn(index + 40, 4, 5),
  } as Vars

  return (
    <div className={`${a.card} ${member.cut ? "" : a.noCut}`} data-card={index}
      data-current={current || undefined}
      style={style}
    >
      <div className={a.tilt} data-tilt>
        <div className={a.frame} />
        <div className={a.photo}>
          <Image
            src={member.img}
            alt=""
            fill
            sizes="(min-width: 900px) 440px, 72vw"
            style={{ objectPosition: member.op }}
          />
        </div>
        <div className={a.bigname} aria-hidden="true">
          <span className={member.name.length > 5 ? a.long : undefined}>{member.name}</span>
        </div>
        {member.cut && cut ? (
          <>
            <div className={a.shade} style={{ "--cx": box.cx, "--cy": box.cy, "--cw2": box.cw } as Vars}>
              <Image src={member.cut} alt="" width={cut.w} height={cut.h} sizes="(min-width: 900px) 480px, 80vw" />
            </div>
            <div className={a.cut} style={{ "--cx": box.cx, "--cy": box.cy, "--cw2": box.cw } as Vars}>
              <Image src={member.cut} alt="" width={cut.w} height={cut.h} sizes="(min-width: 900px) 480px, 80vw" />
            </div>
          </>
        ) : null}
        <div className={a.tapes} aria-hidden="true">
          <span className={a.tape} />
          <span className={`${a.tape} ${a.tapeB}`} />
        </div>
        <div className={a.note} aria-hidden="true">
          <b>{member.name}</b>
          <s>{member.role || `${pad(index + 1)} / ${pad(total)}`}</s>
        </div>
        <div className={a.veil} data-veil aria-hidden="true" />
      </div>
      <button
        type="button"
        className={a.hit}
        aria-label={`${member.name}${member.role ? ` — ${member.role}` : ""}. ${ABOUT["karta.otevrit"]}`}
        aria-current={current || undefined}
        data-label={`${ABOUT["karta.otevrit"]} ↗`}
        onClick={() => onPress(index)}
        onFocus={(event) => {
          // Jen klávesnice (Tab) — klik myší kartu nevybírá dvakrát.
          if (event.currentTarget.matches(":focus-visible")) onFocusCard?.(index)
        }}
      />
    </div>
  )
}
