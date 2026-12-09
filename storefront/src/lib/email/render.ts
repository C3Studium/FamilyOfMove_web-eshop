/**
 * Vykreslení e-mailu: šablona + data → předmět, HTML a text (5. 12. 2026).
 *
 * Tady je všechno, co dřív dělal Resend provider v backendu MEZI přijetím
 * notifikace a odesláním (`backend/src/modules/resend/service.ts`, `send()`),
 * ve stejném pořadí a se stejnými pravidly:
 *
 * 1. jazyk e-mailu — `locale` z požadavku, jinak `data.locale`; bez něj česky,
 * 2. země odkazů — `data.link_country`, jinak země objednávky v datech
 *    (`storefrontCountryOf`), jen u cizojazyčného e-mailu,
 * 3. přepravní klíče (`__resendTags`, `__attachments`) do šablony nejdou,
 * 4. odkazy na obchod v datech se přepíší do země e-mailu (`/cz/…` → `/sk/…`),
 * 5. vlastní znění z administrace → Emaily (`texts`) — jen česky,
 * 6. živé právní údaje do patičky (`legalFacts`; `null` = manifest),
 * 7. předmět: `data.subject` > `texts.subject` > výchozí v jazyce e-mailu.
 *
 * Čistá funkce bez Nextu a bez sítě: data i právní údaje dostane hotové
 * (`send.ts` / API je obstarají), takže ji stejně volají API routy, testy
 * i porovnání vykreslení (`scripts/email-parity`).
 */
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { toPlainText } from "@react-email/render"
import { withEmailTextOverrides, withEmailLocale } from "./components/email-i18n"
import { withEmailLegalFacts } from "./components/email-ui"
import { EMAIL_COPY } from "./copy"
import { EMAIL_TEMPLATES } from "./registry"
import { parseEmailLocale, type EmailLocale } from "./shared/email-locale"
import type { LiveLegalFacts } from "./shared/legal"
import {
  localizeStorefrontLinks,
  storefrontCountryOf,
  withStorefrontCountry,
} from "./shared/storefront-url"
import { defaultSubject } from "./subjects"

/** Klíče v `data`, které jsou přepravní metadata, ne obsah šablony. */
export const TRANSPORT_KEYS = ["__resendTags", "__attachments"] as const

const DOCTYPE =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">'

export class UnknownEmailTemplateError extends Error {
  constructor(template: string) {
    super(`Šablona "${template}" neexistuje.`)
    this.name = "UnknownEmailTemplateError"
  }
}

export type RenderEmailInput = {
  template: string
  /** Data šablony — tentýž tvar, který backend dřív dával provideru. */
  data?: Record<string, unknown> | null
  /** Jazyk e-mailu; bez něj `data.locale`, bez obojího čeština. */
  locale?: string | null
  /** Ukázková data šablony místo `data` (náhled v administraci). */
  preview?: boolean
  /** Vlastní znění z administrace → Emaily (pole `COPY` + `subject`). */
  texts?: Record<string, string> | null
  /** Živé právní údaje pro patičku; `null` = identita z manifestu. */
  legalFacts?: LiveLegalFacts | null
}

export type RenderedEmail = {
  subject: string
  html: string
  text: string
  locale: EmailLocale | null
}

/** `data` pro šablonu — bez přepravních klíčů. */
export const templateDataOf = (data: unknown): unknown => {
  if (
    !data ||
    typeof data !== "object" ||
    !TRANSPORT_KEYS.some((key) => key in (data as Record<string, unknown>))
  ) {
    return data
  }
  const rest = { ...(data as Record<string, unknown>) }
  for (const key of TRANSPORT_KEYS) {
    delete rest[key]
  }
  return rest
}

/**
 * React 19 přidává ke každému `<img>` do hlavičky `<link rel="preload"
 * as="image">` (React 18 to nedělal). Poštovní klienti ho nepotřebují a
 * e-mail by se proti dosavadnímu jen zvětšil — pryč s ním, stejně jako to
 * dělá `@react-email/render` 2.x.
 */
export const stripImagePreloadLinks = (html: string): string =>
  html.replace(/<link\b[^>]*\/?>/gi, (tag) =>
    /\brel=["']?preload["']?/i.test(tag) && /\bas=["']?image["']?/i.test(tag) ? "" : tag
  )

/** Element → HTML dokument, tak jak jde ven (doctype + statický markup). */
export const renderEmailElement = (element: React.ReactNode): string =>
  DOCTYPE + stripImagePreloadLinks(renderToStaticMarkup(element as React.ReactElement))

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length ? value : null

export const renderEmail = (input: RenderEmailInput): RenderedEmail => {
  const entry = EMAIL_TEMPLATES[input.template]
  if (!entry || !Object.prototype.hasOwnProperty.call(EMAIL_TEMPLATES, input.template)) {
    throw new UnknownEmailTemplateError(input.template)
  }

  const raw = (input.data ?? {}) as Record<string, unknown>
  const emailLocale = parseEmailLocale(input.locale ?? raw.locale)

  const linkCountry =
    emailLocale && emailLocale !== "cs"
      ? (typeof raw.link_country === "string" ? raw.link_country : null) ??
        storefrontCountryOf(raw.order)
      : null

  // Vlastní znění jen česky — zákazníci z ciziny dostávají překlad z kódu.
  const ownTexts =
    emailLocale && emailLocale !== "cs"
      ? null
      : input.texts && Object.keys(input.texts).length
        ? input.texts
        : null
  const ownCopy = EMAIL_COPY[input.template]
  const textOverrides = ownTexts && ownCopy ? { copy: ownCopy, values: ownTexts } : null

  const body = input.preview
    ? entry.preview()
    : entry.render(
        localizeStorefrontLinks(templateDataOf(input.data ?? {}), emailLocale, linkCountry)
      )

  const element = withEmailLocale(
    withEmailLegalFacts(withEmailTextOverrides(body, textOverrides), input.legalFacts ?? null),
    emailLocale
  )

  // Odkazy, které šablona staví až při vykreslení (`storeLink()`…), do
  // země jazyka e-mailu — `withStorefrontCountry` drží zemi jen pro tenhle běh.
  const html = withStorefrontCountry(emailLocale, () => renderEmailElement(element), linkCountry)

  const subject =
    (input.preview ? null : nonEmpty(raw.subject)) ??
    (ownTexts?.subject?.trim() || defaultSubject(input.template, emailLocale))

  return { subject, html, text: toPlainText(html), locale: emailLocale }
}
