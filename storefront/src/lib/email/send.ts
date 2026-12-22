/**
 * Odeslání e-mailu přes Resend — jediné místo, odkud obchod posílá
 * zákaznické e-maily a e-maily majitelce (5. 12. 2026).
 *
 * ## Proč ve storefrontu
 *
 * Backend se přepisuje do Rustu a ten React Email šablony vykreslit neumí.
 * Storefront je React a šablony umí, takže je to jediná e-mailová služba:
 * backend (Medusa dnes, Rust zítra) pošle šablonu, příjemce a data na
 * `POST /api/internal/email/send` a tady se vykreslí a odešle. Kdo e-mail
 * poslal, s jakými daty a jestli prošel (řádek notifikace, denní strop,
 * opakování, hlídání nezdařených), dál vede backend — tady se jen kreslí
 * a odesílá.
 *
 * ## Nanečisto
 *
 * Bez `RESEND_API_KEY` nebo s `EMAIL_DRY_RUN=1` se neposílá nic: hotový
 * e-mail (předmět, HTML, hlavičky, přílohy) se zapíše do
 * `.data/outbox/<čas>-<šablona>.json` a odpověď je `status: "dry_run"`.
 *
 * ## Co přešlo z Resend provideru beze změny
 *
 * - „•••" v Gmailu: skrytá značka v každém bloku + `X-Entity-Ref-ID` (`neorezavat.ts`),
 * - jednoklikové odhlášení (RFC 8058) podle `unsubscribeLink`/`unsubscribe_url` v datech,
 * - Reply-To: `reply_to` požadavku, jinak `data.reply_to`, jinak adresa obchodu,
 * - štítky kampaně z `data.__resendTags`, přílohy-odkazy z `data.__attachments`,
 * - příloha nesmí shodit e-mail: když Resend zprávu s přílohami odmítne,
 *   odejde znovu bez nich a šablona dostane `attachments_failed: true`.
 */
import { promises as fs } from "node:fs"
import path from "node:path"
import { Resend } from "resend"
import { CONTACT_EMAIL } from "./components/email-ui"
import { hlavickyNeorezavat, neorezavatHtml, novyToken } from "./neorezavat"
import { renderEmail, type RenderedEmail } from "./render"
import type { LiveLegalFacts } from "./shared/legal"

/* ------------------------------------------------------------------ typy */

/** Příloha v požadavku — obsah base64 (kontrakt pro backend v Rustu). */
export type EmailAttachmentInput = {
  filename: string
  content_base64: string
  content_type?: string | null
}

/** Příloha jako odkaz na hostovaný soubor (`data.__attachments`, Medusa). */
export type EmailAttachmentRef = { filename: string; url: string }

export type SendEmailRequest = {
  template: string
  to: string
  data: Record<string, unknown>
  locale?: string | null
  idempotency_key?: string | null
  attachments?: EmailAttachmentInput[]
  from?: string | null
  reply_to?: string | null
  /** Vlastní znění z administrace → Emaily pro tuhle šablonu. */
  texts?: Record<string, string> | null
  /** Právní údaje pro patičku; bez nich si je storefront načte z backendu. */
  legal_facts?: LiveLegalFacts | null
}

export type SendEmailResult = {
  id: string | null
  status: "sent" | "dry_run" | "skipped"
  subject: string
}

/** Chyba poskytovatele (Resend odmítl, síť) → HTTP 502. */
export class EmailProviderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EmailProviderError"
  }
}

/** Chybí nastavení (odesílatel) → HTTP 500. */
export class EmailConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EmailConfigError"
  }
}

type ResendLike = {
  emails: {
    send: (
      payload: Record<string, unknown>,
      options?: { idempotencyKey?: string }
    ) => Promise<{ data: { id: string } | null; error: unknown }>
  }
}

export type SendEmailDeps = {
  env?: NodeJS.ProcessEnv
  /** Klient Resendu (testy ho podvrhnou); jinak z `RESEND_API_KEY`. */
  resend?: ResendLike
  /** Právní údaje, když je volající nepošle (`legal-facts.ts`). */
  loadLegalFacts?: () => Promise<LiveLegalFacts | null>
  now?: () => Date
}

/* ------------------------------------------------------- pomocné funkce */

/**
 * Turns whatever Resend (or the network) handed back into one readable line.
 * (Přesunuto z Resend provideru beze změny.)
 */
export const describeResendError = (error: unknown): string => {
  if (!error) {
    return "Resend nevrátil ID e-mailu ani chybu."
  }
  if (typeof error === "string") {
    return error
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`
  }
  if (typeof error === "object") {
    const candidate = error as { name?: unknown; message?: unknown; statusCode?: unknown }
    const parts = [
      typeof candidate.name === "string" ? candidate.name : null,
      typeof candidate.message === "string" ? candidate.message : null,
      typeof candidate.statusCode === "number" ? `HTTP ${candidate.statusCode}` : null,
    ].filter(Boolean)

    if (parts.length) {
      return parts.join(": ")
    }
  }
  return JSON.stringify(error)
}

/** Strop příloh na jeden e-mail — víc nikdy nepotřebujeme, víc je chyba volajícího. */
export const MAX_EMAIL_ATTACHMENTS = 5

/**
 * Přílohy z `data.__attachments` — pole `{ filename, url }` (Medusa je tam
 * dává, protože notifikační modul ukládá jen `data` a opakované odeslání
 * skládá e-mail znovu z něj). Přijme jen https URL, název `.pdf` bez cesty,
 * nejvýš `MAX_EMAIL_ATTACHMENTS`; cokoli jiného se tiše vynechá.
 */
export const attachmentsFromData = (data: unknown): EmailAttachmentRef[] => {
  const raw =
    data && typeof data === "object"
      ? (data as Record<string, unknown>).__attachments
      : undefined
  if (!Array.isArray(raw)) {
    return []
  }
  const valid: EmailAttachmentRef[] = []
  for (const item of raw) {
    const filename = typeof item?.filename === "string" ? item.filename.trim() : ""
    const url = typeof item?.url === "string" ? item.url.trim() : ""
    if (!/^[^\\/:*?"<>|\u0000-\u001f]{1,120}\.pdf$/i.test(filename)) {
      continue
    }
    let parsed: URL | null = null
    try {
      parsed = new URL(url)
    } catch {
      parsed = null
    }
    if (!parsed || parsed.protocol !== "https:") {
      continue
    }
    valid.push({ filename, url: parsed.toString() })
    if (valid.length >= MAX_EMAIL_ATTACHMENTS) {
      break
    }
  }
  return valid
}

/**
 * Má smysl zkusit e-mail znovu bez příloh? Jen když Resend e-mail odmítl
 * (vrácená chyba API) — ne u kvóty, rate limitu nebo klíče, kde by druhý
 * pokus dopadl stejně, a ne u chyby sítě, kterou řeší opakování notifikace.
 */
export const shouldRetryWithoutAttachments = (error: unknown): boolean => {
  if (!error || typeof error !== "object" || error instanceof Error) {
    return false
  }
  const name = String((error as { name?: unknown }).name ?? "").toLowerCase()
  return ![
    "rate_limit_exceeded",
    "daily_quota_exceeded",
    "monthly_quota_exceeded",
    "missing_api_key",
    "invalid_api_key",
    "restricted_api_key",
  ].includes(name)
}

const resendTagsOf = (data: Record<string, unknown>) => {
  const provided = data.__resendTags
  return Array.isArray(provided)
    ? provided.filter(
        (tag): tag is { name: string; value: string } =>
          !!tag &&
          typeof (tag as { name?: unknown }).name === "string" &&
          typeof (tag as { value?: unknown }).value === "string"
      )
    : []
}

/**
 * Jednoklikové odhlášení (RFC 8058) u všeho, co nese odhlašovací odkaz —
 * newsletter `unsubscribeLink`, e-maily z oprávněného zájmu `unsubscribe_url`.
 */
const unsubscribeHeadersOf = (data: Record<string, unknown>): Record<string, string> => {
  const link =
    [data.unsubscribeLink, data.unsubscribe_url]
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .find(Boolean) ?? ""
  return link && /^https?:\/\//i.test(link)
    ? {
        "List-Unsubscribe": `<${link}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      }
    : {}
}

export const isDryRun = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.EMAIL_DRY_RUN === "1" || !(env.RESEND_API_KEY ?? "").trim()

/** Kam se píšou e-maily nanečisto. */
export const outboxDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.EMAIL_OUTBOX_DIR?.trim() || path.join(process.cwd(), ".data", "outbox")

/* ---------------------------------------------- idempotence (v paměti) */

/**
 * Stejný `idempotency_key` podruhé = nic se neposílá, odpověď `skipped`
 * s id prvního odeslání. Resend má vlastní idempotenci (klíč jde i k němu),
 * tahle paměť chrání i režim nanečisto a ušetří volání. Jen v paměti procesu
 * a na 24 hodin — trvalá evidence je řádek notifikace v backendu.
 */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const IDEMPOTENCY_LIMIT = 2000
const sentByKey = new Map<string, { id: string | null; subject: string; at: number }>()

const rememberSent = (key: string, id: string | null, subject: string, at: number) => {
  if (sentByKey.size >= IDEMPOTENCY_LIMIT) {
    const oldest = sentByKey.keys().next().value
    if (oldest !== undefined) sentByKey.delete(oldest)
  }
  sentByKey.set(key, { id, subject, at })
}

/** Jen pro testy. */
export const _resetIdempotency = () => sentByKey.clear()

/* ------------------------------------------------------------ odeslání */

let cachedClient: { key: string; client: ResendLike } | null = null
const resendClient = (env: NodeJS.ProcessEnv): ResendLike => {
  const key = (env.RESEND_API_KEY ?? "").trim()
  if (!cachedClient || cachedClient.key !== key) {
    cachedClient = { key, client: new Resend(key) as unknown as ResendLike }
  }
  return cachedClient.client
}

const outboxFileName = (at: Date, template: string) =>
  `${at.toISOString().replace(/[:.]/g, "-")}-${template.replace(/[^a-z0-9-]/gi, "_")}`

const writeOutbox = async (
  env: NodeJS.ProcessEnv,
  at: Date,
  template: string,
  record: Record<string, unknown>
): Promise<string> => {
  const dir = outboxDir(env)
  await fs.mkdir(dir, { recursive: true })
  const base = outboxFileName(at, template)
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const file = path.join(dir, `${base}${attempt ? `-${attempt + 1}` : ""}.json`)
    try {
      await fs.writeFile(file, JSON.stringify(record, null, 2), { flag: "wx" })
      return file
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
  throw new Error("Do složky outbox nejde zapsat — 50 souborů se stejným časem.")
}

/**
 * Ukázková data (`backend-rs demo seed`) mají adresy na vyhrazené doméně
 * `ukazka.test` (RFC 2606, neexistuje). Upomínky a potvrzení k nim se
 * neposílají ani nepíšou nanečisto — jen se ohlásí jako přeskočené.
 */
export const DEMO_EMAIL_DOMAIN = "ukazka.test"
export const isDemoRecipient = (to: string): boolean =>
  to.trim().toLowerCase().endsWith(`@${DEMO_EMAIL_DOMAIN}`)

export const sendEmail = async (
  request: SendEmailRequest,
  deps: SendEmailDeps = {}
): Promise<SendEmailResult> => {
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => new Date())
  const data = (request.data ?? {}) as Record<string, unknown>

  if (isDemoRecipient(request.to)) {
    return { id: null, status: "skipped", subject: "" }
  }

  const key = request.idempotency_key?.trim() || null
  if (key) {
    const previous = sentByKey.get(key)
    if (previous && now().getTime() - previous.at < IDEMPOTENCY_TTL_MS) {
      return { id: previous.id, status: "skipped", subject: previous.subject }
    }
  }

  // Právní údaje do patičky — od volajícího, jinak z backendu. Načítají se
  // při každém odeslání (i při opakování), e-mail ukáže to, co platí teď.
  const legalFacts =
    request.legal_facts !== undefined
      ? request.legal_facts
      : deps.loadLegalFacts
        ? await deps.loadLegalFacts().catch(() => null)
        : null

  const render = (extra?: Record<string, unknown>): RenderedEmail =>
    renderEmail({
      template: request.template,
      data: extra ? { ...data, ...extra } : data,
      locale: request.locale,
      texts: request.texts,
      legalFacts,
    })

  const rendered = render()

  const from = request.from?.trim() || env.RESEND_FROM_EMAIL?.trim() || env.RESEND_FROM?.trim() || ""
  const providedReplyTo = typeof data.reply_to === "string" ? data.reply_to : null
  // Odesílá se z noreply adresy — bez Reply-To by odpověď zákazníka skončila
  // v prázdnu. Výchozí je adresa obchodu, kterou e-maily nabízejí i v textu.
  const replyTo =
    request.reply_to?.trim() || (providedReplyTo?.trim() ? providedReplyTo.trim() : CONTACT_EMAIL)
  const tags = resendTagsOf(data)

  const refs = attachmentsFromData(data)
  const inline = (request.attachments ?? []).slice(0, MAX_EMAIL_ATTACHMENTS)
  const hasAttachments = refs.length + inline.length > 0
  const resendAttachments = [
    ...refs.map(({ filename, url }) => ({ filename, path: url })),
    ...inline.map((attachment) => ({
      filename: attachment.filename,
      content: attachment.content_base64,
      ...(attachment.content_type ? { contentType: attachment.content_type } : {}),
    })),
  ]

  const token = novyToken()
  const headers = { ...unsubscribeHeadersOf(data), ...hlavickyNeorezavat(token) }

  const payloadOf = (email: RenderedEmail, withAttachments: boolean) => ({
    from,
    to: [request.to],
    subject: email.subject,
    html: neorezavatHtml(email.html, token),
    replyTo,
    headers,
    ...(tags.length ? { tags } : {}),
    ...(withAttachments && hasAttachments ? { attachments: resendAttachments } : {}),
  })

  if (isDryRun(env)) {
    const at = now()
    await writeOutbox(env, at, request.template, {
      status: "dry_run",
      at: at.toISOString(),
      template: request.template,
      locale: rendered.locale,
      idempotency_key: key,
      from: from || null,
      to: request.to,
      reply_to: replyTo,
      subject: rendered.subject,
      headers,
      tags,
      attachments: [
        ...refs.map(({ filename, url }) => ({ filename, url })),
        ...inline.map((attachment) => ({
          filename: attachment.filename,
          content_type: attachment.content_type ?? null,
          bytes: Buffer.from(attachment.content_base64, "base64").length,
        })),
      ],
      html: neorezavatHtml(rendered.html, token),
      text: rendered.text,
    })
    if (key) rememberSent(key, null, rendered.subject, at.getTime())
    return { id: null, status: "dry_run", subject: rendered.subject }
  }

  if (!from) {
    throw new EmailConfigError(
      "Není nastavený odesílatel — pošlete `from`, nebo nastavte RESEND_FROM_EMAIL ve storefrontu."
    )
  }

  const client = deps.resend ?? resendClient(env)
  const options = key ? { idempotencyKey: key } : undefined

  let sentId: string | null = null
  let error: unknown = null
  let subject = rendered.subject
  try {
    const response = await client.emails.send(payloadOf(rendered, true), options)
    sentId = response.data?.id ?? null
    error = response.error
  } catch (thrown) {
    // SDK hází u chyb přenosu (DNS, timeout) místo vrácené chyby.
    error = thrown
  }

  /*
   * Příloha nesmí shodit celý e-mail. Když Resend zprávu s přílohami
   * odmítne, odejde ještě jednou bez nich — šablona dostane
   * `attachments_failed: true` a místo „v příloze" ukáže odkazy.
   */
  if ((error || !sentId) && hasAttachments && shouldRetryWithoutAttachments(error)) {
    console.warn(
      `[email] E-mail "${request.template}" na ${request.to} s přílohami ` +
        `(${[...refs, ...inline].map((attachment) => attachment.filename).join(", ")}) neprošel: ` +
        `${describeResendError(error)} — posílám ho znovu bez příloh, s odkazy.`
    )
    const retry = render({ attachments_failed: true })
    subject = retry.subject
    try {
      const response = await client.emails.send(
        payloadOf(retry, false),
        key ? { idempotencyKey: `${key}:bez-priloh` } : undefined
      )
      sentId = response.data?.id ?? null
      error = response.error
    } catch (thrown) {
      error = thrown
    }
  }

  if (error || !sentId) {
    const detail = describeResendError(error)
    console.error(
      `[email] Nepodařilo se odeslat e-mail "${request.template}" na ${request.to}: ${detail}`
    )
    throw new EmailProviderError(
      `Resend odmítl e-mail "${request.template}" pro ${request.to}: ${detail}`
    )
  }

  if (key) rememberSent(key, sentId, subject, now().getTime())
  return { id: sentId, status: "sent", subject }
}
