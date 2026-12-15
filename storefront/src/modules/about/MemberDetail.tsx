"use client"

import Image from "next/image"
import type { CSSProperties, ReactNode } from "react"

import { useContactEmails } from "@lib/context/contact-emails"
import { torn, type Member } from "@modules/home/Team/data"

import { ABOUT } from "./copy"
import a from "./about.module.scss"

type Vars = CSSProperties & Record<`--${string}`, string | number>
type TeamMember = Omit<Member, "item">

const pad = (n: number) => String(n).padStart(2, "0")
const SUBT = torn(3, 3, 6)

/** Obrysové ikonky sítí (24×24, tah = currentColor). */
const ICON: Record<string, ReactNode> = {
  instagram: (
    <>
      <rect x="3.5" y="3.5" width="17" height="17" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.2" cy="6.8" r="0.6" fill="currentColor" />
    </>
  ),
  facebook: <path d="M14.5 21v-7.5h2.6l.4-3h-3V8.6c0-.9.3-1.5 1.6-1.5h1.6V4.4a21 21 0 0 0-2.4-.1c-2.4 0-4 1.4-4 4.1v2.1H8.6v3h2.7V21" />,
  youtube: (
    <>
      <rect x="2.5" y="5.5" width="19" height="13" rx="4" />
      <path d="m10 9.2 5 2.8-5 2.8z" fill="currentColor" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5.5" width="18" height="13" rx="1.5" />
      <path d="m3.5 6.5 8.5 6.5 8.5-6.5" />
    </>
  ),
}
const iconOf = (name: string) => ICON[name.toLowerCase()] ?? ICON.mail

/**
 * Údaje člena (obsah karty s údaji z okna člena týmu): jméno, role, fakta,
 * „staty", bio, sítě a listování. Ve scéně vyjede zprava, řada ustoupí doleva.
 */
export default function MemberDetail({
  member,
  index,
  total,
  open,
  onClose,
  onStep,
}: {
  member: TeamMember
  index: number
  total: number
  open: boolean
  onClose: () => void
  onStep: (direction: number) => void
}) {
  const email = useContactEmails().dotazy
  // Sítě člena + společný e-mail týmu (osobní adresy web nezveřejňuje).
  const links: [string, string, string][] = [
    ...member.soc.map(([name, url]) => [name, url, name.toLowerCase()] as [string, string, string]),
    ["E-mail", `mailto:${email}`, "mail"],
  ]
  return (
    <section
      className={a.detail}
      data-open={open || undefined}
      aria-hidden={!open}
      inert={!open}
      aria-labelledby="fom-about-name"
      style={{ "--subt": SUBT } as Vars}
    >
      <button type="button" className={a.back} onClick={onClose}>
        {ABOUT.zpet}
      </button>
      {/* Fotka člena nad údaji — jen telefon naležato (jinde `display: none`,
          líné načtení ji pak ani nestáhne). */}
      <div className={a.pic} key={`p${member.id}`} aria-hidden="true">
        <Image src={member.img} alt="" fill sizes="(max-height: 520px) 90vw, 1px" style={{ objectPosition: member.op }} />
      </div>
      {/* Klíč = člen: při listování se obsah znovu rozjede (pruhy, nástup). */}
      <div className={a.info} key={member.id}>
        <small>
          {ABOUT.nadpis} · {pad(index + 1)} / {pad(total)}
        </small>
        <h3 id="fom-about-name">
          {member.name}
          <span className={a.dot} aria-hidden="true" />
        </h3>
        {member.full ? <div className={a.full}>{member.full}</div> : null}
        {member.role ? <div className={a.role}>{member.role}</div> : null}
        {member.facts.length ? (
          <dl className={a.facts}>
            {member.facts.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {/* Staty vlevo, kontakty vpravo vedle nich. */}
        <div className={a.stack}>
          {member.stats.length ? (
            <div className={a.bars}>
              {member.stats.map(([k, v], bi) => (
                <div key={k} className={a.bar}>
                  <span>{k}</span>
                  <i role="img" aria-label={`${k}: ${v} z 10`}>
                    {Array.from({ length: 10 }, (_, j) => (
                      <b
                        key={j}
                        className={j < v ? a.lit : undefined}
                        style={{ "--bd": `${260 + bi * 80 + j * 40}ms` } as Vars}
                      />
                    ))}
                  </i>
                  <em aria-hidden="true">{v}</em>
                </div>
              ))}
            </div>
          ) : null}
          <ul className={a.links} aria-label={`Kontakt — ${member.name}`}>
            {links.map(([name, url, icon], li) => (
              <li key={url} style={{ "--ld": `${380 + li * 70}ms` } as Vars}>
                <a href={url} {...(icon === "mail" ? {} : { target: "_blank", rel: "noopener noreferrer" })}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    {iconOf(icon)}
                  </svg>
                  <span>{name}</span>
                  <i aria-hidden="true">{icon === "mail" ? "→" : "↗"}</i>
                </a>
              </li>
            ))}
          </ul>
        </div>
        {member.bio ? <p className={a.bio}>{member.bio}</p> : null}
        {total > 1 ? (
          <div className={a.mnav}>
            <button type="button" onClick={() => onStep(-1)}>
              {ABOUT.predchozi}
            </button>
            <button type="button" onClick={() => onStep(1)}>
              {ABOUT.dalsi}
            </button>
          </div>
        ) : null}
      </div>
    </section>
  )
}
