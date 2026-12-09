"use client"

import { editable, editableDoc } from "@c3studium/valecms/edit"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import { LEGAL_FAQ } from "@lib/legal/faq"
import { useLegalFacts } from "@lib/legal/facts-context"
import { renderInline } from "@lib/legal/inline"
import type { CopyBlock } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useParams } from "next/navigation"
import { useEffect, useMemo, useState, type ReactNode } from "react"

import { plainAnswer, type FaqEntry } from "./data"
import s from "./style.module.scss"

const ALL = "Vše"

const norm = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")

/** Zvýrazní první výskyt hledaného v otázce (prototyp `hl()`). */
function highlight(text: string, query: string): ReactNode {
  if (!query) return text
  const at = norm(text).indexOf(norm(query))
  if (at < 0) return text
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  )
}

export default function FaqClient({
  chips,
  list,
  texts,
}: {
  chips: string[]
  list: FaqEntry[]
  /** Blok `dotazy.otazky` — anotace přepisů a lístek pod seznamem. */
  texts: CopyBlock | null
}) {
  useEditRerender()
  const { countryCode } = useParams<{ countryCode: string }>()
  const facts = useLegalFacts()
  const [category, setCategory] = useState(ALL)
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState<string[]>([])
  const [feedback, setFeedback] = useState<Record<string, "y" | "n">>({})

  /* `#<otázka>` rozbalí otázku; staré `#faq-kurzy` vybere kategorii stejného jména. */
  useEffect(() => {
    const hash = decodeURIComponent(window.location.hash.slice(1))
    if (!hash) return
    const entry = list.find((item) => item.id === hash)
    if (entry) {
      setOpen([entry.id])
      window.setTimeout(() => scrollWithLenis(`#${CSS.escape(entry.id)}`), 120)
      return
    }
    const legacy = LEGAL_FAQ.find((group) => group.id === hash)?.title
    const chip = legacy && chips.find((name) => name.toLocaleLowerCase("cs") === legacy.toLocaleLowerCase("cs"))
    if (chip) setCategory(chip)
    // Jen při příchodu na stránku.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const visible = useMemo(() => {
    const q = norm(query.trim())
    return list.filter(
      (item) =>
        (category === ALL || item.category === category) &&
        (!q || norm(`${item.question} ${plainAnswer(item.answer)}`).includes(q))
    )
  }, [category, list, query])

  const counts = useMemo(() => {
    const map: Record<string, number> = { [ALL]: list.length }
    for (const item of list) if (item.category) map[item.category] = (map[item.category] ?? 0) + 1
    return map
  }, [list])

  const renderAnswer = (text: string) =>
    text
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean)
      .map((paragraph, index) => (
        <p key={index}>
          {renderInline(paragraph, {
            hrefFor: (path) => `/${countryCode}${path}`,
            placeholderClassName: s.placeholder,
            facts,
          })}
        </p>
      ))

  const toggle = (id: string) =>
    setOpen((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]))

  const q = query.trim()

  return (
    <div className={s.wrap}>
      <div className={s.cats} role="group" aria-label="Kategorie otázek">
        {[ALL, ...chips].map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={category === name}
            onClick={() => setCategory(name)}
          >
            <span>{name}</span>
            <em>{counts[name] ?? 0}</em>
          </button>
        ))}
      </div>

      <div className={s.main}>
        <div className={s.search}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="M15.5 15.5 21 21" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Hledej v otázkách…"
            aria-label="Hledej v otázkách"
            autoComplete="off"
            enterKeyHint="search"
          />
        </div>

        <p className={s.count} aria-live="polite">
          {visible.length === list.length ? `${list.length} otázek` : `${visible.length} z ${list.length} otázek`}
        </p>

        {visible.length ? (
          <div className={s.list}>
            {visible.map((item) => {
              const isOpen = open.includes(item.id)
              const docAttrs = item.doc?.docId ? editableDoc({ id: item.doc.docId }, item.doc.docType) : {}
              const inBlock = !item.doc && texts && item.cmsIndex >= 0
              return (
                <div key={item.id} id={item.id} className={s.fq} data-open={isOpen || undefined} {...docAttrs}>
                  <h3>
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      aria-controls={`${item.id}-odpoved`}
                      onClick={() => toggle(item.id)}
                    >
                      <span>
                        {item.category ? <small>{item.category}</small> : null}
                        <span {...(inBlock ? editable(texts, `questions.${item.cmsIndex}.question`) : {})}>
                          {highlight(item.question, q)}
                        </span>
                      </span>
                      <i aria-hidden="true">+</i>
                    </button>
                  </h3>
                  <div
                    className={s.answer}
                    id={`${item.id}-odpoved`}
                    role="region"
                    aria-label={item.question}
                    inert={!isOpen}
                  >
                    <div>
                      <div
                        className={s.answerCopy}
                        {...(inBlock ? editable(texts, `questions.${item.cmsIndex}.answer`) : {})}
                      >
                        {renderAnswer(item.answer)}
                      </div>
                      <div className={s.ok}>
                        {feedback[item.id] === "y" ? (
                          "Díky! 🙌"
                        ) : feedback[item.id] === "n" ? (
                          <>
                            Díky —{" "}
                            <LocalizedClientLink href="/podpora#napis-nam" className={s.lnk}>
                              napiš nám
                            </LocalizedClientLink>
                            , doplníme to.
                          </>
                        ) : (
                          <>
                            Pomohlo to?
                            <button type="button" onClick={() => setFeedback((f) => ({ ...f, [item.id]: "y" }))}>
                              Jo
                            </button>
                            <button type="button" onClick={() => setFeedback((f) => ({ ...f, [item.id]: "n" }))}>
                              Ne
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <p className={s.none}>
            <b>Nic.</b> Zkus jiné slovo nebo jinou kategorii.
          </p>
        )}

        <p className={s.note}>
          <span {...(texts ? editable(texts, "headline") : {})}>
            {texts?.headline?.trim() || "Odpověď tu není?"}
          </span>{" "}
          <LocalizedClientLink
            href="/podpora#napis-nam"
            className={s.lnk}
            {...(texts ? editable(texts, "accent.3") : {})}
          >
            {texts?.accent?.[3]?.trim() || "Napiš nám"}
          </LocalizedClientLink>
        </p>
      </div>
    </div>
  )
}
