import { timingSafeEqual } from "node:crypto"
import { EMAIL_COPY } from "./copy"
import { loadEmailLegalFacts } from "./legal-facts"
import { EMAIL_TEMPLATE_IDS, isEmailTemplate } from "./registry"
import { renderEmail, UnknownEmailTemplateError } from "./render"
import {
  EmailConfigError,
  EmailProviderError,
  MAX_EMAIL_ATTACHMENTS,
  sendEmail,
  type EmailAttachmentInput,
  type SendEmailDeps,
  type SendEmailRequest,
} from "./send"
import type { LiveLegalFacts } from "./shared/legal"
import { DEFAULT_SUBJECTS_CS, FALLBACK_SUBJECT } from "./subjects"

/**
 * Interní e-mailové API storefrontu — `app/api/internal/email/*` (5. 12. 2026).
 *
 * Volá ho jen backend (Medusa dnes, Rust zítra), nikdy prohlížeč:
 * `authorization: Bearer <SERVICE_PAIR_SECRET>` — totéž tajemství, kterým se
 * služby párují a kterým web chodí na `/store` (`shop-server.ts`). Když
 * `SERVICE_PAIR_SECRET` chybí, platí `REVALIDATE_SECRET` (stejně jako
 * `/api/parovani`).
 *
 * Kontrakt (Rust backend se podle něj píše — neměnit bez dohody):
 *
 * `POST /api/internal/email/send`
 *   `{ template, to, data, locale?, idempotency_key?, attachments?: [{ filename,
 *   content_base64, content_type }], from?, reply_to? }`
 *   → 200 `{ id: string|null, status: "sent"|"dry_run"|"skipped", subject }`
 *
 * `POST /api/internal/email/render` — totéž bez `to` → 200 `{ subject, html, text }`
 *
 * Chyby `{ type, message }`: 401 špatné/chybějící tajemství, 400 neznámá
 * šablona nebo vadné tělo, 502 Resend odmítl / nedostupný, 500 chyba
 * vykreslení nebo nastavení.
 *
 * Nepovinná rozšíření (oba backendy je smí vynechat):
 * - `texts` — vlastní znění šablony z administrace → Emaily (`{ pole: text,
 *   subject? }`, jen čeština). Bez nich znění z kódu. Medusa je posílá
 *   z nastavení obchodu (`email_texts`), náhled v administraci rozepsané.
 * - `legal_facts` — právní údaje do patičky; bez nich si je storefront
 *   načte z `GET /store/legal/facts` backendu.
 * - `preview: true` (jen `/render`) — ukázková data šablony místo `data`.
 *
 * Obsluha běží v samostatně sestaveném balíku (`.email-dist/email.cjs`,
 * viz `runtime.ts`), ne v bundlu route handleru: route handlery v `app/`
 * běží v serverové vrstvě Reactu (react-server), kde `createContext` a
 * `useContext` neexistují — šablony je potřebují (jazyk, patička, vlastní
 * znění). Balík si bere obyčejný React z node_modules.
 */

export type ApiErrorType =
  | "unauthorized"
  | "method_not_allowed"
  | "invalid_body"
  | "unknown_template"
  | "render_error"
  | "config_error"
  | "provider_error"

export class EmailApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: ApiErrorType,
    message: string
  ) {
    super(message)
    this.name = "EmailApiError"
  }
}

/* ------------------------------------------------------------- přístup */

export const serviceSecret = (env: NodeJS.ProcessEnv = process.env): string =>
  (env.SERVICE_PAIR_SECRET || env.REVALIDATE_SECRET || "").trim()

const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const assertAuthorized = (
  authorization: string | string[] | undefined,
  env: NodeJS.ProcessEnv = process.env
) => {
  const expected = serviceSecret(env)
  if (!expected) {
    throw new EmailApiError(
      401,
      "unauthorized",
      "Storefront nemá nastavené SERVICE_PAIR_SECRET ani REVALIDATE_SECRET — interní API je zavřené."
    )
  }
  const header = Array.isArray(authorization) ? authorization[0] : authorization
  const match = /^Bearer\s+(.+)$/i.exec(header?.trim() ?? "")
  if (!match || !sameSecret(match[1].trim(), expected)) {
    throw new EmailApiError(401, "unauthorized", "Chybí nebo nesedí tajemství (authorization: Bearer …).")
  }
}

/* ---------------------------------------------------------- validace */

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)

const invalid = (message: string) => new EmailApiError(400, "invalid_body", message)

const optionalString = (body: Record<string, unknown>, key: string, max: number): string | null => {
  const value = body[key]
  if (value === undefined || value === null) return null
  if (typeof value !== "string" || value.length > max) {
    throw invalid(`Pole \`${key}\` musí být text (nejvýš ${max} znaků).`)
  }
  return value
}

const textsOf = (body: Record<string, unknown>): Record<string, string> | null => {
  const value = body.texts
  if (value === undefined || value === null) return null
  if (!isObject(value)) throw invalid("Pole `texts` musí být objekt { pole: text }.")
  const out: Record<string, string> = {}
  for (const [key, text] of Object.entries(value)) {
    if (typeof text === "string") out[key] = text
  }
  return out
}

const legalFactsOf = (body: Record<string, unknown>): LiveLegalFacts | null | undefined => {
  if (!("legal_facts" in body) || body.legal_facts === undefined) return undefined
  if (body.legal_facts === null) return null
  if (!isObject(body.legal_facts)) throw invalid("Pole `legal_facts` musí být objekt nebo null.")
  return body.legal_facts as LiveLegalFacts
}

const BASE64 = /^[A-Za-z0-9+/\r\n]*={0,2}$/

const attachmentsOf = (body: Record<string, unknown>): EmailAttachmentInput[] => {
  const value = body.attachments
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw invalid("Pole `attachments` musí být pole.")
  if (value.length > MAX_EMAIL_ATTACHMENTS) {
    throw invalid(`Nejvýš ${MAX_EMAIL_ATTACHMENTS} příloh na jeden e-mail.`)
  }
  return value.map((item, index) => {
    if (!isObject(item)) throw invalid(`Příloha ${index + 1} není objekt.`)
    const filename = typeof item.filename === "string" ? item.filename.trim() : ""
    if (!filename || filename.length > 200 || /[\\/\u0000-\u001f]/.test(filename)) {
      throw invalid(`Příloha ${index + 1}: chybí nebo vadný \`filename\`.`)
    }
    const content = item.content_base64
    if (typeof content !== "string" || !content.length || !BASE64.test(content)) {
      throw invalid(`Příloha ${index + 1}: \`content_base64\` musí být base64.`)
    }
    const contentType = item.content_type
    if (contentType !== undefined && contentType !== null && typeof contentType !== "string") {
      throw invalid(`Příloha ${index + 1}: \`content_type\` musí být text.`)
    }
    return { filename, content_base64: content, content_type: contentType ?? null }
  })
}

const templateOf = (body: Record<string, unknown>): string => {
  const template = body.template
  if (typeof template !== "string" || !template.trim()) {
    throw invalid("Chybí `template`.")
  }
  if (!isEmailTemplate(template)) {
    throw new EmailApiError(
      400,
      "unknown_template",
      `Šablona "${template}" neexistuje. Známé šablony: ${EMAIL_TEMPLATE_IDS.join(", ")}.`
    )
  }
  return template
}

const dataOf = (body: Record<string, unknown>, required: boolean): Record<string, unknown> => {
  const data = body.data
  if (data === undefined || data === null) {
    if (required) throw invalid("Chybí `data` (objekt s daty šablony).")
    return {}
  }
  if (!isObject(data)) throw invalid("Pole `data` musí být objekt.")
  return data
}

export const parseSendBody = (body: unknown): SendEmailRequest => {
  if (!isObject(body)) throw invalid("Tělo musí být JSON objekt.")
  const template = templateOf(body)
  const to = typeof body.to === "string" ? body.to.trim() : ""
  if (!to || to.length > 320 || !/^[^\s@,;]+@[^\s@,;]+$/.test(to)) {
    throw invalid("Pole `to` musí být jedna e-mailová adresa.")
  }
  const legalFacts = legalFactsOf(body)
  return {
    template,
    to,
    data: dataOf(body, true),
    locale: optionalString(body, "locale", 16),
    idempotency_key: optionalString(body, "idempotency_key", 256),
    attachments: attachmentsOf(body),
    from: optionalString(body, "from", 320),
    reply_to: optionalString(body, "reply_to", 320),
    texts: textsOf(body),
    ...(legalFacts !== undefined ? { legal_facts: legalFacts } : {}),
  }
}

export type RenderRequest = {
  template: string
  data: Record<string, unknown>
  locale: string | null
  preview: boolean
  texts: Record<string, string> | null
  /** Náhled ve Studiu: `data-copy-key` u textů šablony. */
  mark_copy: boolean
  legal_facts?: LiveLegalFacts | null
}

export const parseRenderBody = (body: unknown): RenderRequest => {
  if (!isObject(body)) throw invalid("Tělo musí být JSON objekt.")
  const template = templateOf(body)
  const preview = body.preview === true
  const legalFacts = legalFactsOf(body)
  return {
    template,
    data: dataOf(body, !preview),
    locale: optionalString(body, "locale", 16),
    preview,
    texts: textsOf(body),
    mark_copy: body.mark_copy === true,
    ...(legalFacts !== undefined ? { legal_facts: legalFacts } : {}),
  }
}

/* ------------------------------------------------------------ obsluha */

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  })

const fail = (error: unknown): Response => {
  if (error instanceof EmailApiError) {
    return json(
      error.status,
      { type: error.type, message: error.message },
      error.status === 405 ? { allow: error.message.includes("GET") ? "GET" : "POST" } : {}
    )
  }
  if (error instanceof UnknownEmailTemplateError) {
    return json(400, { type: "unknown_template", message: error.message })
  }
  if (error instanceof EmailProviderError) {
    return json(502, { type: "provider_error", message: error.message })
  }
  if (error instanceof EmailConfigError) {
    return json(500, { type: "config_error", message: error.message })
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  console.error("[email] Vykreslení e-mailu spadlo:", error)
  return json(500, { type: "render_error", message })
}

const readJson = async (request: Request): Promise<unknown> => {
  try {
    return await request.json()
  } catch {
    throw invalid("Tělo není platný JSON.")
  }
}

/**
 * `GET /api/internal/email/templates` — seznam šablon s výchozím českým
 * předmětem a textovými poli `COPY` (administrace → Emaily z nich skládá
 * formulář vlastního znění; dřív je četla přímo ze šablon v backendu).
 */
export const emailTemplateCatalog = () =>
  EMAIL_TEMPLATE_IDS.map((id) => {
    const cs = (EMAIL_COPY[id]?.cs ?? {}) as Record<string, unknown>
    return {
      id,
      subject: DEFAULT_SUBJECTS_CS[id] ?? FALLBACK_SUBJECT,
      fields: Object.fromEntries(
        Object.entries(cs).filter((entry): entry is [string, string] => typeof entry[1] === "string")
      ),
    }
  })

export type EmailEndpoint = "send" | "render" | "templates"

const METHOD: Record<EmailEndpoint, "GET" | "POST"> = { send: "POST", render: "POST", templates: "GET" }

export type EmailHandlerDeps = {
  env?: NodeJS.ProcessEnv
  /** Testy podvrhnou odeslání (Resend, právní údaje). */
  sendDeps?: Omit<SendEmailDeps, "env">
  loadLegalFacts?: () => Promise<LiveLegalFacts | null>
}

/** Jeden vstup pro všechny tři routy (`app/api/internal/email/<routa>/route.ts`). */
export const handleEmailRequest = async (
  endpoint: EmailEndpoint,
  request: Request,
  deps: EmailHandlerDeps = {}
): Promise<Response> => {
  const env = deps.env ?? process.env
  const loadLegalFacts = deps.loadLegalFacts ?? (() => loadEmailLegalFacts(env))
  try {
    if (request.method !== METHOD[endpoint]) {
      throw new EmailApiError(405, "method_not_allowed", `Jen ${METHOD[endpoint]}.`)
    }
    assertAuthorized(request.headers.get("authorization") ?? undefined, env)

    if (endpoint === "templates") {
      return json(200, { templates: emailTemplateCatalog() })
    }

    const body = await readJson(request)

    if (endpoint === "send") {
      const parsed = parseSendBody(body)
      const result = await sendEmail(parsed, { loadLegalFacts, ...deps.sendDeps, env })
      return json(200, result)
    }

    const parsed = parseRenderBody(body)
    const legalFacts = parsed.legal_facts !== undefined ? parsed.legal_facts : await loadLegalFacts()
    const rendered = renderEmail({
      template: parsed.template,
      data: parsed.data,
      locale: parsed.locale,
      preview: parsed.preview,
      texts: parsed.texts,
      markCopy: parsed.mark_copy,
      legalFacts,
    })
    return json(200, { subject: rendered.subject, html: rendered.html, text: rendered.text })
  } catch (error) {
    return fail(error)
  }
}
