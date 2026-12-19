import * as React from "react"
import {
  DEFAULT_EMAIL_LOCALE,
  formatEmailDate,
  intlLocale,
  pick,
  type EmailLocale,
  type Localized,
} from "../shared/email-locale"

/**
 * Jazyk vykreslovaného e-mailu — kontext, ne props.
 *
 * Stejný důvod jako u právních údajů v patičce (`EmailLegalFactsContext`):
 * šablon je přes padesát a všechny sdílí `EmailLayout`, `Greeting`,
 * `Signature`… Jazyk by jinak musel projít každou komponentou. Resend
 * provider přečte `data.locale` a obalí jím vykreslený e-mail
 * (`withEmailLocale`). Bez kontextu (náhledy, testy, staré notifikace
 * bez `locale`) je e-mail česky — tak, jak byl vždycky.
 *
 * Texty šablon žijí u šablony jako `Localized<…>` objekt (všechny čtyři
 * jazyky povinně, TypeScript chybějící jazyk nepustí) a šablona si je
 * vezme přes `useCopy`. Kopie celých šablon po jazycích by se rozjely
 * při první úpravě rozvržení.
 */
export const EmailLocaleContext = React.createContext<EmailLocale>(DEFAULT_EMAIL_LOCALE)

/** Obalí e-mail jazykem; čeština (výchozí) obal nepotřebuje. */
export const withEmailLocale = (
  email: React.ReactNode,
  locale: EmailLocale | null | undefined
): React.ReactNode =>
  locale && locale !== DEFAULT_EMAIL_LOCALE ? (
    <EmailLocaleContext.Provider value={locale}>{email}</EmailLocaleContext.Provider>
  ) : (
    email
  )

export const useEmailLocale = (): EmailLocale => React.useContext(EmailLocaleContext)

/**
 * Vlastní znění z administrace → Emaily (15. 11. 2026). Platí jen pro texty
 * TÉ šablony, která se vykresluje (`copy` je její objekt `COPY` — porovnává se
 * identita, ať se nepřepíšou společné texty patičky nebo podpisu), jen česky
 * a jen u textových polí. Prázdný text = výchozí znění.
 */
export type EmailTextOverrides = {
  copy: Localized<Record<string, unknown>> | null
  values: Record<string, string>
}

export const EmailTextOverridesContext = React.createContext<EmailTextOverrides | null>(null)

export const withEmailTextOverrides = (
  email: React.ReactNode,
  overrides: EmailTextOverrides | null | undefined
): React.ReactNode =>
  overrides?.copy && Object.keys(overrides.values ?? {}).length ? (
    <EmailTextOverridesContext.Provider value={overrides}>{email}</EmailTextOverridesContext.Provider>
  ) : (
    email
  )

/**
 * Značky textů pro úpravu přímo v náhledu e-mailu ve Studiu (19. 12. 2026).
 * Jen v náhledu (`mark_copy`), nikdy v odeslaném e-mailu: každý text šablony
 * dostane neviditelné značky s klíčem pole a `renderEmail` je po vykreslení
 * změní na `<span data-copy-key="…">` (v textu), resp. smaže (atributy, `<title>`).
 * Viz `markCopyHtml` v `render.ts`.
 */
export const COPY_MARK_START = "\uE000"
export const COPY_MARK_MID = "\uE001"
export const COPY_MARK_END = "\uE002"
/* Technická pole v COPY, která šablona porovnává — ta se nikdy neznačí. */
const NOT_MARKED = new Set(["locale", "currency", "lang", "dir"])

export const EmailCopyMarkContext = React.createContext<Localized<Record<string, unknown>> | null>(null)

export const withEmailCopyMarks = (
  email: React.ReactNode,
  copy: Localized<Record<string, unknown>> | null | undefined
): React.ReactNode =>
  copy ? <EmailCopyMarkContext.Provider value={copy}>{email}</EmailCopyMarkContext.Provider> : email

/** Texty šablony v jazyce e-mailu (s vlastním zněním z administrace). */
export const useCopy = <T,>(copy: Localized<T>): T => {
  const locale = useEmailLocale()
  const overrides = React.useContext(EmailTextOverridesContext)
  const markFor = React.useContext(EmailCopyMarkContext)
  const base = pick(locale, copy)
  const own = locale === DEFAULT_EMAIL_LOCALE && !!overrides && (overrides.copy as unknown) === (copy as unknown)
  const mark = locale === DEFAULT_EMAIL_LOCALE && (markFor as unknown) === (copy as unknown)
  if (!own && !mark) return base
  const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  if (own) {
    for (const [key, value] of Object.entries(overrides!.values)) {
      if (typeof merged[key] === "string" && typeof value === "string" && value.trim()) {
        merged[key] = value
      }
    }
  }
  if (mark) {
    for (const [key, value] of Object.entries(merged)) {
      if (typeof value === "string" && value.length && !NOT_MARKED.has(key)) {
        merged[key] = `${COPY_MARK_START}${key}${COPY_MARK_MID}${value}${COPY_MARK_END}`
      }
    }
  }
  return merged as T
}

/**
 * Texty šablony, která se posílá jen česky (kurzy, kampaně): ostatní jazyky
 * dostanou totéž znění — tak, jak to bylo, když věty stály přímo v šabloně.
 */
export const csOnly = <T,>(cs: T): Localized<T> => ({ cs, sk: cs, pl: cs, de: cs, en: cs })

/**
 * Dosadí do věty skutečné hodnoty za `{značky}` („Částku {castka} vám vracím…").
 * Věta tak jde ve Studiu upravit celá; značky editor hlídá, ať nezmizí.
 */
export const fill = (text: string, values: Record<string, string | number>): string =>
  Object.entries(values).reduce((out, [mark, value]) => out.split(`{${mark}}`).join(String(value)), text)

/** Datum podle jazyka e-mailu — pro šablony, které formátují samy. */
export const useFormatDate = () => {
  const locale = useEmailLocale()
  return (value: unknown, options?: Intl.DateTimeFormatOptions) =>
    formatEmailDate(value, locale, options)
}

/** `Intl` locale e-mailu („sk-SK"…) — pro `Intl.NumberFormat` v šablonách. */
export const useIntlLocale = (): string => intlLocale(useEmailLocale())
