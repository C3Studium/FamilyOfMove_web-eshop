"use client"

import { editable } from "@c3studium/valecms/edit"
import { useContactEmails } from "@lib/context/contact-emails"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { fillPlaceholders, itemFieldPath } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useId, useRef, useState, type FormEvent } from "react"

import { itemOr } from "../copy"
import { DEFAULT_TOPICS, type ContactPrefill } from "./prefill"
import { composeMessage, failureMessage, sendContact } from "./submit"
import s from "./style.module.scss"

/*
 * Kontaktní formulář podpory (prototyp 08, `#cForm`).
 *
 * Blok `podpora.formular` (položky klíčované popiskem):
 *   pole.jmeno · pole.email · pole.tema · pole.objednavka · pole.objednavka.vzor
 *   pole.zprava · pole.zprava.vzor · odeslat
 *   odeslano.stitek · odeslano ({jmeno}) · odeslano.kopie ({email})
 *   accent[]  = témata v nabídce (prázdné = výchozí šestice z kódu)
 *
 * V kódu zůstává (jako v kontaktním okně): souhlas se zpracováním údajů,
 * chybové hlášky, „nepovinné" u čísla objednávky a stav „Odesílám…".
 */

type Errors = Partial<Record<"name" | "email" | "message" | "consent", boolean>>
type State =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent"; name: string; email: string }
  | { kind: "failed"; message: string }

const MAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

const Arrow = () => (
  <svg viewBox="0 0 22 12" aria-hidden="true">
    <path d="M0 6h20M15 1l5 5-5 5" />
  </svg>
)

export default function ContactForm({
  block,
  prefill,
  idPrefix = "kontakt",
}: {
  block: CopyBlock | null
  prefill?: ContactPrefill | null
  /** Předpona `id` polí — formulář může být na stránce jen jednou, ale ať je to jisté. */
  idPrefix?: string
}) {
  useEditRerender()
  const emails = useContactEmails()
  const uid = useId()
  const id = (name: string) => `${idPrefix}-${name}-${uid}`
  const formRef = useRef<HTMLFormElement>(null)
  const [errors, setErrors] = useState<Errors>({})
  const [state, setState] = useState<State>({ kind: "idle" })
  const [subject, setSubject] = useState(prefill?.subject ?? "")

  const t = (label: string, fallback: string) => itemOr(block, label, fallback)
  const ed = (label: string) => {
    const path = itemFieldPath(block ?? undefined, label)
    return block && path ? editable(block, path) : {}
  }

  const cmsTopics = (block?.accent ?? []).map((topic) => topic.trim()).filter(Boolean)
  const topics = cmsTopics.length ? cmsTopics : DEFAULT_TOPICS
  const initialTopic = topics[Math.min(prefill?.topicIndex ?? 0, topics.length - 1)]

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (state.kind === "sending") return

    const data = new FormData(event.currentTarget)
    const read = (field: string) => String(data.get(field) ?? "").trim()
    const name = read("name")
    const email = read("email")
    const message = read("message")

    const next: Errors = {
      name: !name,
      email: !MAIL.test(email),
      message: message.length < 5,
      consent: data.get("consent") !== "on",
    }
    setErrors(next)
    const firstBad = (["name", "email", "message", "consent"] as const).find((key) => next[key])
    if (firstBad) {
      formRef.current?.querySelector<HTMLElement>(`[name="${firstBad}"]`)?.focus()
      return
    }

    setState({ kind: "sending" })
    const result = await sendContact({
      name,
      email,
      website: read("website"),
      message: composeMessage({
        topic: read("topic") || initialTopic,
        subject,
        order: read("order"),
        message,
      }),
    })

    setState(
      result.ok
        ? { kind: "sent", name, email }
        : { kind: "failed", message: failureMessage(result.status) }
    )
  }

  if (state.kind === "sent") {
    const firstName = state.name.split(/\s+/)[0]
    return (
      <div className={s.sent} role="status">
        <div className={s.sentNote}>
          <small {...ed("odeslano.stitek")}>{t("odeslano.stitek", "Odesláno")}</small>
          {fillPlaceholders(
            t("odeslano", "Díky, {jmeno}! Ozveme se do druhého pracovního dne."),
            { jmeno: firstName }
          )}
        </div>
        <p className={s.sentCopy}>
          {fillPlaceholders(
            t("odeslano.kopie", "Potvrzení s kopií zprávy ti přijde na {email}."),
            { email: state.email }
          )}
        </p>
      </div>
    )
  }

  const err = (key: keyof Errors) => (errors[key] ? { "aria-invalid": true as const } : {})
  const describedBy = (key: keyof Errors) =>
    errors[key] ? { "aria-describedby": id(`${key}-err`) } : {}

  return (
    <form ref={formRef} className={s.form} noValidate onSubmit={handleSubmit}>
      {subject ? (
        <p className={s.subject}>
          <span>
            <small>Předmět</small>
            {subject.replace(/^[^:]+:\s*/, "")}
          </span>
          <button type="button" onClick={() => setSubject("")} aria-label="Zrušit předmět zprávy">
            ×
          </button>
        </p>
      ) : null}

      <div className={s.fields}>
        <div className={s.field}>
          <label htmlFor={id("name")} {...ed("pole.jmeno")}>
            {t("pole.jmeno", "Jméno")}
          </label>
          <input
            id={id("name")}
            name="name"
            type="text"
            autoComplete="name"
            required
            {...err("name")}
            {...describedBy("name")}
          />
          {errors.name ? (
            <span className={s.error} id={id("name-err")}>
              Vyplň prosím.
            </span>
          ) : null}
        </div>

        <div className={s.field}>
          <label htmlFor={id("email")} {...ed("pole.email")}>
            {t("pole.email", "E-mail")}
          </label>
          <input
            id={id("email")}
            name="email"
            type="email"
            inputMode="email"
            autoComplete="email"
            required
            {...err("email")}
            {...describedBy("email")}
          />
          {errors.email ? (
            <span className={s.error} id={id("email-err")}>
              Zadej platný e-mail.
            </span>
          ) : null}
        </div>

        <div className={`${s.field} ${s.wide}`}>
          <label htmlFor={id("topic")} {...ed("pole.tema")}>
            {t("pole.tema", "Téma")}
          </label>
          <select id={id("topic")} name="topic" defaultValue={initialTopic}>
            {topics.map((topic) => (
              <option key={topic}>{topic}</option>
            ))}
          </select>
        </div>

        <div className={`${s.field} ${s.wide}`}>
          <label htmlFor={id("order")}>
            <span {...ed("pole.objednavka")}>{t("pole.objednavka", "Číslo objednávky")}</span>{" "}
            <em>nepovinné</em>
          </label>
          <input
            id={id("order")}
            name="order"
            type="text"
            autoComplete="off"
            placeholder={t("pole.objednavka.vzor", "např. 1042")}
          />
        </div>

        <div className={`${s.field} ${s.wide}`}>
          <label htmlFor={id("message")} {...ed("pole.zprava")}>
            {t("pole.zprava", "Zpráva")}
          </label>
          <textarea
            id={id("message")}
            name="message"
            required
            placeholder={t("pole.zprava.vzor", "S čím ti můžeme pomoct?")}
            {...err("message")}
            {...describedBy("message")}
          />
          {errors.message ? (
            <span className={s.error} id={id("message-err")}>
              Napiš aspoň pár slov.
            </span>
          ) : null}
        </div>
      </div>

      {/* Past na roboty — člověk pole nevidí ani na něj nedojde tabulátorem. */}
      <div className={s.honeypot} aria-hidden="true">
        <label htmlFor={id("website")}>Nevyplňujte</label>
        <input id={id("website")} type="text" name="website" tabIndex={-1} autoComplete="off" />
      </div>

      <label className={s.check} data-invalid={errors.consent || undefined}>
        <input type="checkbox" name="consent" {...err("consent")} {...describedBy("consent")} />
        <i aria-hidden="true" />
        <span>
          Beru na vědomí{" "}
          <LocalizedClientLink href="/ochrana-osobnich-udaju">
            zpracování osobních údajů
          </LocalizedClientLink>{" "}
          kvůli vyřízení dotazu.
        </span>
      </label>
      {errors.consent ? (
        <span className={s.error} id={id("consent-err")}>
          Bez souhlasu ti nemůžeme odpovědět.
        </span>
      ) : null}

      {state.kind === "failed" ? (
        <p className={s.failed} role="alert">
          {state.message} <a href={`mailto:${emails.dotazy}`}>{emails.dotazy}</a>
        </p>
      ) : null}

      <button className={s.cta} type="submit" disabled={state.kind === "sending"}>
        <span {...(state.kind === "sending" ? {} : ed("odeslat"))}>
          {state.kind === "sending" ? "Odesílám…" : t("odeslat", "Odeslat")}
        </span>
        <Arrow />
      </button>
    </form>
  )
}
