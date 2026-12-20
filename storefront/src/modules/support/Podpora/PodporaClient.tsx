"use client"

import { editable } from "@c3studium/valecms/edit"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { itemFieldPath } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import Sketch from "@modules/common/Sketch"
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react"

import ContactForm from "../ContactForm"
import type { ContactPrefill } from "../ContactForm/prefill"
import { fieldOr, itemOr } from "../copy"
import type { SearchEntry } from "../search-index"
import SmartLink from "../SmartLink"
import { FALLBACK_CHIPS, type Topic } from "./data"
import s from "./style.module.scss"

type Channels = {
  email: string
  phone: string
  phoneDial: string
  name: string
  address: string
  ico: string
}

type Props = {
  hero: CopyBlock | null
  search: CopyBlock | null
  topicsBlock: CopyBlock | null
  topics: Topic[]
  contact: CopyBlock | null
  form: CopyBlock | null
  index: SearchEntry[]
  channels: Channels
  prefill: ContactPrefill | null
}

/** editable() jen tam, kde blok i cesta existují. */
const ed = (block: CopyBlock | null, path?: string) => (block && path ? editable(block, path) : {})
const edItem = (block: CopyBlock | null, label: string) =>
  ed(block, itemFieldPath(block ?? undefined, label))

const norm = (value: string) =>
  value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")

const FORM_ID = "napis-nam"

export default function PodporaClient({
  hero,
  search,
  topicsBlock,
  topics,
  contact,
  form,
  index,
  channels,
  prefill,
}: Props) {
  useEditRerender()

  // Přišel-li člověk s předmětem (karta aktivity, dotaz k výrobku), formulář mu přijede.
  useEffect(() => {
    if (!prefill || window.location.hash) return
    const timer = window.setTimeout(() => scrollWithLenis(`#${FORM_ID}`), 250)
    return () => window.clearTimeout(timer)
  }, [prefill])

  const accent0 = hero?.accent?.[0]?.trim() || "jak ti můžeme"
  const accent1 = hero?.accent?.[1]?.trim() || "pomoct?"

  return (
    <>
      <div className={s.hub}>
        <div className={s.hubTitle}>
          <h1 className={s.h1}>
            <span className={s.line}>
              <span {...ed(hero, "title")}>{fieldOr(hero, "title", "Podpora")}</span>
            </span>
          </h1>
          <p className={s.marker}>
            <span {...ed(hero, "accent.0")}>{accent0}</span>{" "}
            <b className={s.hl} {...ed(hero, "accent.1")}>
              {accent1}
            </b>
          </p>
          <Sketch name="podpora" className={s.sketch} />
        </div>
        <SupportSearch block={search} index={index} />
      </div>

      {/* Napiš nám první, témata pod ním (majitel, 14. 12. 2026). */}
      <section className={s.blk} aria-labelledby="podpora-kontakt" id={FORM_ID}>
        <div className={s.sh}>
          <i aria-hidden="true">01</i>
          <h2 id="podpora-kontakt" {...ed(contact, "title")}>
            {fieldOr(contact, "title", "Napiš nám")}
          </h2>
          <small {...ed(contact, "headline")}>
            {fieldOr(contact, "headline", "odpovídáme do druhého pracovního dne")}
          </small>
        </div>

        <div className={s.contact}>
          <div>
            <dl className={s.ways}>
              <div>
                <dt>E-mail</dt>
                <dd>
                  <a href={`mailto:${channels.email}`} className={s.big}>
                    {channels.email}
                  </a>
                </dd>
                <dd className={s.when} {...edItem(contact, "email.poznamka")}>
                  {itemOr(contact, "email.poznamka", "kdykoli")}
                </dd>
              </div>
              <div>
                <dt>Telefon</dt>
                <dd>
                  <a href={`tel:${channels.phoneDial}`} className={s.big}>
                    {channels.phone}
                  </a>
                </dd>
                <dd className={s.when} {...edItem(contact, "telefon.poznamka")}>
                  {itemOr(contact, "telefon.poznamka", "Po–Pá 9:00–17:00")}
                </dd>
              </div>
              <div>
                <dt>Osobně</dt>
                <dd className={s.big} {...edItem(contact, "osobne")}>
                  {itemOr(contact, "osobne", "Na tréninku")}
                </dd>
                <dd className={s.when} {...edItem(contact, "osobne.poznamka")}>
                  {itemOr(contact, "osobne.poznamka", "u kteréhokoli trenéra")}
                </dd>
              </div>
              <div>
                <dt>Spolek</dt>
                <dd className={s.org}>
                  {channels.name}
                  <br />
                  {channels.address}
                  {channels.ico ? ` · IČO ${channels.ico}` : ""}
                </dd>
              </div>
            </dl>
            <p className={s.tip}>
              <small>Tip</small>
              <span {...edItem(contact, "tip")}>
                {itemOr(contact, "tip", "Číslo objednávky nebo jméno dítěte v e-mailu = rychlejší odpověď.")}
              </span>
            </p>
          </div>

          <ContactForm block={form} prefill={prefill} idPrefix="podpora" />
        </div>
      </section>

      <section className={s.blk} aria-labelledby="podpora-temata">
        <div className={s.sh}>
          <i aria-hidden="true">02</i>
          <h2 id="podpora-temata" {...ed(topicsBlock, "title")}>
            {fieldOr(topicsBlock, "title", "Témata")}
          </h2>
        </div>
        <ul className={s.topics}>
          {topics.map((topic, i) => (
            <li key={`${topic.key}-${i}`}>
              <SmartLink href={topic.href} className={s.topic} data-yellow={topic.yellow || undefined}>
                <svg
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                  dangerouslySetInnerHTML={{ __html: topic.icon }}
                />
                <span className={s.n} aria-hidden="true">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <b {...ed(topicsBlock, topic.item >= 0 ? `items.${topic.item}.value` : undefined)}>
                  {topic.title}
                </b>
                <p {...ed(topicsBlock, topic.item >= 0 ? `items.${topic.item}.note` : undefined)}>
                  {topic.desc}
                </p>
                <span className={s.lnk} aria-hidden="true">
                  Otevřít
                </span>
              </SmartLink>
            </li>
          ))}
        </ul>
      </section>
    </>
  )
}

/* ── hledání v otázkách a pravidlech (prototyp `#srch`) ── */

function SupportSearch({ block, index }: { block: CopyBlock | null; index: SearchEntry[] }) {
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const uid = useId()
  const inputId = `podpora-hledani-${uid}`
  const listId = `podpora-vysledky-${uid}`

  const prepared = useMemo(
    () => index.map((entry) => ({ entry, title: norm(entry.title), text: norm(entry.text) })),
    [index]
  )

  const hits = useMemo(() => {
    const value = norm(query.trim())
    if (value.length < 2) return null
    const words = value.split(/\s+/)
    return prepared
      .map(({ entry, title, text }) => ({
        entry,
        score: words.reduce(
          (sum, word) => sum + (title.includes(word) ? 3 : 0) + (text.includes(word) ? 1 : 0),
          0
        ),
      }))
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 7)
      .map((hit) => hit.entry)
  }, [prepared, query])

  useEffect(() => {
    if (!open) return
    const onDown = (event: PointerEvent) => {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener("pointerdown", onDown)
    return () => document.removeEventListener("pointerdown", onDown)
  }, [open])

  const shown = open && hits !== null

  const links = () => Array.from(listRef.current?.querySelectorAll<HTMLAnchorElement>("a[role=option]") ?? [])

  const onInputKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault()
      links()[0]?.focus()
    } else if (event.key === "Escape") {
      setOpen(false)
    }
  }

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = links()
    const at = all.indexOf(document.activeElement as HTMLAnchorElement)
    if (event.key === "ArrowDown") {
      event.preventDefault()
      all[at + 1]?.focus()
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      ;(all[at - 1] ?? inputRef.current)?.focus()
    } else if (event.key === "Escape") {
      setOpen(false)
      inputRef.current?.focus()
    }
  }

  const goWrite = () => {
    setOpen(false)
    scrollWithLenis(`#${FORM_ID}`)
    window.setTimeout(() => document.querySelector<HTMLTextAreaElement>(`#${FORM_ID} textarea`)?.focus({ preventScroll: true }), 600)
  }

  const chips = (block?.accent ?? []).map((chip) => chip.trim()).filter(Boolean)

  return (
    <div className={s.search} ref={boxRef} data-open={shown || undefined}>
      <label htmlFor={inputId} {...ed(block, "title")}>
        {fieldOr(block, "title", "Hledej v otázkách a pravidlech")}
      </label>
      <div className={s.sbox}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="M15.5 15.5 21 21" />
        </svg>
        <input
          ref={inputRef}
          id={inputId}
          type="search"
          role="combobox"
          aria-expanded={shown}
          aria-controls={listId}
          aria-autocomplete="list"
          autoComplete="off"
          enterKeyHint="search"
          placeholder={fieldOr(block, "headline", "např. vrácení, velikost, tábor, pojišťovna…")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onInputKey}
        />
        <div
          className={s.results}
          id={listId}
          role="listbox"
          aria-label="Výsledky hledání"
          ref={listRef}
          onKeyDown={onListKey}
          hidden={!shown}
        >
          {hits?.length ? (
            hits.map((entry) => (
              <LocalizedClientLink
                key={entry.href + entry.title}
                href={entry.href}
                role="option"
                aria-selected={false}
                onClick={() => setOpen(false)}
              >
                <small>{entry.kicker}</small>
                {entry.title}
              </LocalizedClientLink>
            ))
          ) : (
            <p>
              <span {...edItem(block, "prazdne")}>
                {itemOr(block, "prazdne", "Nic jsme nenašli. Zkus jiné slovo, nebo nám")}
              </span>{" "}
              <button type="button" className={s.lnkBtn} onClick={goWrite}>
                napiš
              </button>
              .
            </p>
          )}
        </div>
      </div>
      <div className={s.chips} {...(chips.length ? ed(block, "accent") : {})}>
        {(chips.length ? chips : FALLBACK_CHIPS).map((chip) => (
          <button
            key={chip}
            type="button"
            onClick={() => {
              setQuery(chip)
              setOpen(true)
              inputRef.current?.focus()
            }}
          >
            {chip}
          </button>
        ))}
      </div>
    </div>
  )
}
