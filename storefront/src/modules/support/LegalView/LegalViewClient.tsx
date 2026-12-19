"use client"

import { EditableText, TextSlot } from "@c3studium/valecms/texts"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import type { LegalFacts } from "@lib/legal/facts"
import { renderInline } from "@lib/legal/inline"
import type { LegalBlock, LegalDocumentVersion } from "@lib/legal/types"
import { openCookiePreferences } from "@lib/util/cookie-consent"
import type {
  LegalNotice,
  LegalPdfLink,
  LegalPresentation,
  LegalVersionLink,
} from "@modules/legal/LegalDocument"
import type { LegalExtraFile } from "@modules/legal/Downloads"
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react"

import PageHead from "../HelpShell/PageHead"
import SmartLink from "../SmartLink"
import type { HelpTab } from "../tabs"
import s from "./style.module.scss"

/*
 * Klientská půlka právní stránky ve FoM podobě. Dostává přesně data, která
 * `LegalPage` posílá do `LegalDocument` (viz `./index.tsx`), a znění vykresluje
 * stejnými pravidly: odstavec, odrážky, číslovaný seznam, tabulka (první buňka
 * řádku = záhlaví řádku), rámeček, formulář k vyplnění; vnořená značka přes
 * `renderInline` s fakty verze. Klientská je kvůli obsahu, který sleduje
 * čtení, a tlačítku tisku.
 */

type Props = {
  doc: LegalDocumentVersion
  facts: LegalFacts
  presentation: LegalPresentation
  effectiveLabel: string
  countryCode: string
  notices?: LegalNotice[]
  pdf?: LegalPdfLink | null
  versions?: LegalVersionLink[]
  files?: LegalExtraFile[]
  supplements?: Record<string, ReactNode>
  tab: HelpTab
}

type Inline = (text: string) => ReactNode[]

/** Souvisí (boční sloupec): stránky, kam se z dokumentu nejčastěji pokračuje. */
const RELATED: Partial<Record<HelpTab, [string, string][]>> = {
  "obchodni-podminky": [
    ["/reklamacni-rad", "Reklamační řád"],
    ["/odstoupeni-od-smlouvy", "Formulář pro odstoupení"],
    ["/doprava-a-platba", "Doprava a platba"],
    ["/ochrana-osobnich-udaju", "Ochrana osobních údajů"],
  ],
  gdpr: [
    ["/cookies", "Cookies"],
    ["/smluvni-podminky", "Obchodní podmínky"],
    ["/podpora#napis-nam", "Napiš nám"],
  ],
  cookies: [
    ["/ochrana-osobnich-udaju", "Ochrana osobních údajů"],
    ["/smluvni-podminky", "Obchodní podmínky"],
  ],
  reklamace: [
    ["/reklamacni-protokol", "Reklamační protokol"],
    ["/odstoupeni-od-smlouvy", "Formulář pro odstoupení"],
    ["/smluvni-podminky", "Obchodní podmínky"],
  ],
  doprava: [
    ["/smluvni-podminky", "Obchodní podmínky"],
    ["/reklamacni-rad", "Reklamační řád"],
    ["/dotazy", "Časté otázky"],
  ],
}

/** Slova dokumentu — na odhad doby čtení (200 slov za minutu). */
function words(blocks: LegalBlock[]): number {
  const count = (text?: string) => (text ? text.split(/\s+/).filter(Boolean).length : 0)
  return blocks.reduce((sum, block) => {
    switch (block.type) {
      case "p":
        return sum + count(block.text)
      case "ul":
      case "ol":
        return sum + block.items.reduce((n, item) => n + count(item), 0)
      case "table":
        return sum + [...block.head, ...block.rows.flat()].reduce((n, cell) => n + count(cell), 0)
      case "box":
        return sum + count(block.title) + words(block.blocks)
      case "form":
        return sum + block.fields.reduce((n, field) => n + count(field.label), 0)
    }
  }, 0)
}

function Blocks({ blocks, inline }: { blocks: LegalBlock[]; inline: Inline }) {
  return (
    <>
      {blocks.map((block, index) => (
        <Block key={index} block={block} inline={inline} />
      ))}
    </>
  )
}

function Block({ block, inline }: { block: LegalBlock; inline: Inline }) {
  switch (block.type) {
    case "p":
      return <p>{inline(block.text)}</p>
    case "ul":
      return (
        <ul>
          {block.items.map((item, index) => (
            <li key={index}>{inline(item)}</li>
          ))}
        </ul>
      )
    case "ol":
      return (
        <ol>
          {block.items.map((item, index) => (
            <li key={index}>{inline(item)}</li>
          ))}
        </ol>
      )
    case "table":
      return (
        /* Široká tabulka se na telefonu posouvá do strany sama, ne celá stránka. */
        <div className={s.tableScroll} role="region" aria-label={block.caption ?? "Tabulka"} tabIndex={0}>
          <table className={s.table}>
            {block.caption ? <caption>{inline(block.caption)}</caption> : null}
            <thead>
              <tr>
                {block.head.map((cell, index) => (
                  <th key={index} scope="col">
                    {inline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) =>
                    cellIndex === 0 ? (
                      <th key={cellIndex} scope="row">
                        {inline(cell)}
                      </th>
                    ) : (
                      <td key={cellIndex}>{inline(cell)}</td>
                    )
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    case "box":
      return (
        <div className={s.box} role="note">
          {block.title ? <h3>{inline(block.title)}</h3> : null}
          <Blocks blocks={block.blocks} inline={inline} />
        </div>
      )
    case "form":
      return (
        <div className={s.form}>
          {block.title ? <h3>{inline(block.title)}</h3> : null}
          <dl>
            {block.fields.map((field, index) => (
              <div key={index}>
                <dt>{inline(field.label)}</dt>
                {field.value ? (
                  <dd>{inline(field.value)}</dd>
                ) : (
                  /* Prázdné místo k ručnímu vyplnění po vytištění. */
                  <dd className={s.blank}>
                    <span className={s.sr}>(vyplňte)</span>
                  </dd>
                )}
              </div>
            ))}
          </dl>
          {block.note ? <p className={s.formNote}>{inline(block.note)}</p> : null}
        </div>
      )
  }
}

/** Velikost v jednotkách, které se čtou (jako `@modules/legal/Downloads`). */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} kB`
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`
}

const fileKind = (mime?: string) =>
  mime === "application/pdf" ? "PDF" : mime?.startsWith("image/") ? "Obrázek" : "Soubor"

export default function LegalViewClient({
  doc,
  facts,
  presentation,
  effectiveLabel,
  countryCode,
  notices = [],
  pdf = null,
  versions = [],
  files = [],
  supplements,
  tab,
}: Props) {
  const sections = doc.sections
  const [activeId, setActiveId] = useState(sections[0]?.id ?? "")
  const [tocOpen, setTocOpen] = useState(false)
  const articleRef = useRef<HTMLElement>(null)
  const progressRef = useRef<HTMLElement>(null)

  const inline = useCallback<Inline>(
    (text) =>
      renderInline(text, {
        hrefFor: (path) => `/${countryCode}${path}`,
        placeholderClassName: s.placeholder,
        facts,
      }),
    [countryCode, facts]
  )

  /* Aktivní kapitola v obsahu (jako `LegalDocument`). */
  useEffect(() => {
    const elements = sections
      .map(({ id }) => document.getElementById(id))
      .filter((element): element is HTMLElement => Boolean(element))
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)
        if (visible[0]?.target.id) setActiveId(visible[0].target.id)
      },
      { rootMargin: "-18% 0px -62% 0px", threshold: [0, 0.2, 0.6] }
    )
    elements.forEach((element) => observer.observe(element))
    return () => observer.disconnect()
  }, [sections])

  /* Pruh přečteno (prototyp `.prog`). Výška okna z layout viewportu, ne z innerHeight. */
  useEffect(() => {
    let frame = 0
    const update = () => {
      frame = 0
      const article = articleRef.current
      const bar = progressRef.current
      if (!article || !bar) return
      const viewport = document.documentElement.clientHeight
      const rect = article.getBoundingClientRect()
      const span = Math.max(1, rect.height - viewport * 0.3)
      const p = Math.min(1, Math.max(0, (viewport * 0.35 - rect.top) / span))
      bar.style.transform = `scaleX(${p.toFixed(3)})`
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    window.addEventListener("scroll", onScroll, { passive: true })
    window.addEventListener("resize", onScroll)
    return () => {
      window.removeEventListener("scroll", onScroll)
      window.removeEventListener("resize", onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [])

  const goTo = (id: string) => {
    const target = document.getElementById(id)
    if (!target) return
    scrollWithLenis(target)
    history.replaceState(null, "", `#${id}`)
    setTocOpen(false)
  }

  const minutes = Math.max(1, Math.round(sections.reduce((n, section) => n + words(section.blocks), 0) / 200))
  const [effectiveLead, effectiveDate] = effectiveLabel.split(/ od /)
  const accent = presentation.accent.trim()
  const split = accent.lastIndexOf(" ")
  const marker: [string, string] = split > 0 ? [accent.slice(0, split), accent.slice(split + 1)] : ["", accent]
  const related = RELATED[tab] ?? []

  return (
    <>
      <PageHead
        title={doc.title}
        titleId="legal-document-title"
        marker={marker}
        meta={[
          <b key="e">{presentation.eyebrow}</b>,
          effectiveDate ? (
            <Fragment key="v">
              {effectiveLead} od <b>{effectiveDate}</b>
            </Fragment>
          ) : (
            <b key="v">{effectiveLabel}</b>
          ),
          <Fragment key="k">
            Kapitol <b>{sections.length}</b>
          </Fragment>,
          <Fragment key="c">
            Čtení <b>{minutes} min</b>
          </Fragment>,
        ]}
      >
        {doc.summary ? <p className={s.lead}>{inline(doc.summary)}</p> : null}
      </PageHead>

      <div className={s.lg}>
        {/* data-lenis-prevent: obsah je na desktopu vlastní posuvná oblast (dlouhé obchodní
            podmínky se na nízký notebook nevejdou) — bez toho by kolečko odrolovalo stránku. */}
        <nav className={s.toc} aria-label="Obsah dokumentu" data-open={tocOpen || undefined} data-lenis-prevent>
          <h2 className={s.tocHead}>
            <button type="button" aria-expanded={tocOpen} onClick={() => setTocOpen((open) => !open)}>
              <span>Obsah</span>
              <em>{String(sections.length).padStart(2, "0")}</em>
            </button>
          </h2>
          <ol>
            {sections.map((section, index) => (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  aria-current={section.id === activeId ? "location" : undefined}
                  onClick={(event) => {
                    event.preventDefault()
                    goTo(section.id)
                  }}
                >
                  <b>{String(index + 1).padStart(2, "0")}</b>
                  <span>{section.title}</span>
                </a>
              </li>
            ))}
          </ol>
          <div className={s.prog} aria-hidden="true">
            <i ref={progressRef} />
          </div>
          <div className={s.tools}>
            <button type="button" className={s.lnk} onClick={() => window.print()}>
              Tisk
            </button>
            {pdf ? (
              <a className={s.lnk} href={pdf.href} download target="_blank" rel="noopener noreferrer">
                Stáhnout PDF
              </a>
            ) : null}
          </div>
        </nav>

        <article className={s.body} ref={articleRef} aria-labelledby="legal-document-title">
          {notices.map((notice, index) => (
            <div key={index} className={s.notice} data-tone={notice.tone} role="note">
              <p>
                {notice.text}
                {notice.link ? (
                  <>
                    {" "}
                    <a href={notice.link.href}>{notice.link.label}</a>
                  </>
                ) : null}
              </p>
            </div>
          ))}

          {sections.map((section, index) => (
            <section key={section.id} id={section.id} className={s.sec} aria-labelledby={`${section.id}-title`}>
              <h2 id={`${section.id}-title`}>
                <i aria-hidden="true">{String(index + 1).padStart(2, "0")}</i>
                <span>{section.title}</span>
              </h2>
              <Blocks blocks={section.blocks} inline={inline} />
              {supplements?.[section.id] ? (
                <Fragment key={`${section.id}-supplement`}>{supplements[section.id]}</Fragment>
              ) : null}
            </section>
          ))}

          {tab === "cookies" ? (
            <div className={s.cookies}>
              <p>Souhlas s nepovinnými cookies změníš nebo odvoláš kdykoli.</p>
              <button type="button" className={s.btn} onClick={() => openCookiePreferences()}>
                Nastavení cookies
              </button>
            </div>
          ) : null}

          <section className={s.downloads} aria-labelledby="ke-stazeni">
            <h2 id="ke-stazeni">Ke stažení</h2>
            <ul>
              <li>
                {pdf ? (
                  <a href={pdf.href} download target="_blank" rel="noopener noreferrer">
                    <em>PDF</em>
                    <span>
                      <b>{doc.title} (PDF)</b>
                      <small>{effectiveLabel}</small>
                    </span>
                    {pdf.bytes ? <small className={s.size}>{formatSize(pdf.bytes)}</small> : null}
                  </a>
                ) : (
                  <button type="button" onClick={() => window.print()}>
                    <em>Tisk</em>
                    <span>
                      <b>Vytisknout {doc.title.toLocaleLowerCase("cs")}</b>
                      <EditableText id="legal.legaldocument_1" as="small" />
                    </span>
                  </button>
                )}
              </li>
              {versions.map((version) => (
                <li key={version.href}>
                  <a href={version.href}>
                    <em>Znění</em>
                    <span>
                      <b>{version.title}</b>
                      {version.description ? <small>{version.description}</small> : null}
                    </span>
                  </a>
                </li>
              ))}
            </ul>

            <TextSlot ids={["legal.legaldocument_1", "legal.downloads_1"]} className={s.filesNote} />
            {files.length ? (
              <>
                <h3 id="dalsi-soubory">Další soubory ke stažení</h3>
                <EditableText id="legal.downloads_1" as="p" className={s.filesNote} />
                <ul aria-labelledby="dalsi-soubory">
                  {files.map((file, index) => (
                    <li key={`${file.href}-${index}`}>
                      <a href={file.href} target="_blank" rel="noopener noreferrer">
                        <em>{fileKind(file.mime)}</em>
                        <span>
                          <b>{file.title}</b>
                          {file.description ? <small>{file.description}</small> : null}
                        </span>
                        {file.bytes ? <small className={s.size}>{formatSize(file.bytes)}</small> : null}
                      </a>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </section>
        </article>

        <aside className={s.aside} aria-label="Souvisí">
          {related.length ? (
            <div className={s.asideBox}>
              <h2>Souvisí</h2>
              {related.map(([href, label]) => (
                <SmartLink key={href} href={href}>
                  {label} →
                </SmartLink>
              ))}
            </div>
          ) : null}
          <div className={`${s.asideBox} ${s.hist}`}>
            <h2>Znění</h2>
            <div>
              <span>
                <b>{effectiveLabel}</b>
              </span>
              <span>toto znění</span>
            </div>
            {versions.map((version) => (
              <a key={version.href} href={version.href}>
                <span>{version.title.split(" — ").pop()}</span>
                <span>{version.description}</span>
              </a>
            ))}
          </div>
        </aside>
      </div>
    </>
  )
}
