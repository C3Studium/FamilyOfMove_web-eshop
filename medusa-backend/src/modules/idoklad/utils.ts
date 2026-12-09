import {
  isPackagingLine,
  PACKAGING_TITLE,
  withPackagingUnderProducts,
} from "../../lib/packaging-lines"
import { orderLanguageOf } from "../../lib/email-locale"
import { toAmount } from "../../lib/ship-gate"
import {
  ITEM_TYPE_NORMAL,
  PRICE_TYPE_WITH_VAT,
  REPORT_LANGUAGE_CZ,
  REPORT_LANGUAGE_DE,
  REPORT_LANGUAGE_EN,
  REPORT_LANGUAGE_SK,
  VAT_RATE_TYPE_BASIC,
  VAT_RATE_TYPE_ZERO,
  type IdokladBankAccount,
  type IdokladContactPayload,
  type IdokladExchangeRate,
  type IdokladEnvelope,
  type IdokladInvoiceDefault,
  type IdokladInvoiceItemPayload,
  type IdokladInvoicePayload,
  type IdokladPaymentOption,
  type IdokladTokenResponse,
} from "./types"

export const IDOKLAD_API_URL = "https://api.idoklad.cz/v3"

/**
 * Two token endpoints exist. The documented v3 client-credentials flow runs
 * against the v2 identity endpoint and *requires* the `application_id` from
 * the Developer portal; the legacy endpoint predates the portal and takes only
 * client id + secret. Which one we call is decided by whether an application
 * id was configured — see `createTokenRequest`.
 */
export const IDOKLAD_TOKEN_URL_V2 =
  "https://identity.idoklad.cz/server/v2/connect/token"
export const IDOKLAD_TOKEN_URL_LEGACY =
  "https://identity.idoklad.cz/server/connect/token"

export class IdokladApiError extends Error {
  readonly httpStatus?: number
  readonly errorCode?: number

  constructor(
    message: string,
    options: { httpStatus?: number; errorCode?: number; cause?: unknown } = {}
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = "IdokladApiError"
    this.httpStatus = options.httpStatus
    this.errorCode = options.errorCode
  }
}

/** `true` for "true"/"1"/"yes"/"on" and boolean true — mirrors comgate's flag parsing. */
export const resolveBooleanOption = (value: unknown): boolean => {
  if (typeof value === "boolean") {
    return value
  }
  return ["1", "true", "yes", "on"].includes(
    String(value ?? "")
      .trim()
      .toLowerCase()
  )
}

export const resolveNumericOption = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "") {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined
}

/**
 * A calendar date in Prague, as iDoklad wants it (`YYYY-MM-DD`). UTC would
 * flip an invoice issued after midnight CET to the previous day.
 */
export const pragueDate = (value?: string | Date | null): string => {
  const date = value ? new Date(value) : new Date()
  const source = Number.isNaN(date.getTime()) ? new Date() : date
  // sv-SE formats as ISO `YYYY-MM-DD`, which is the whole point of the locale.
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Prague",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(source)
}

export const round2 = (value: number): number => Math.round(value * 100) / 100

const truncate = (value: unknown, max: number): string =>
  String(value ?? "")
    .trim()
    .slice(0, max)

/** VariableSymbol allows at most 10 characters and only digits make sense. */
export const toVariableSymbol = (displayId: unknown): string | undefined => {
  const digits = String(displayId ?? "").replace(/\D/g, "").slice(0, 10)
  return digits.length ? digits : undefined
}

type TokenRequestInput = {
  clientId: string
  clientSecret: string
  applicationId?: string
}

export const createTokenRequest = (
  input: TokenRequestInput
): { url: string; body: URLSearchParams } => {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    scope: "idoklad_api",
  })

  if (input.applicationId) {
    body.set("application_id", input.applicationId)
    return { url: IDOKLAD_TOKEN_URL_V2, body }
  }

  return { url: IDOKLAD_TOKEN_URL_LEGACY, body }
}

export const requestIdokladToken = async (
  input: TokenRequestInput & { timeoutMs?: number }
): Promise<IdokladTokenResponse> => {
  const { url, body } = createTokenRequest(input)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? 15_000)

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: controller.signal,
    })

    const raw = await response.text()
    let payload: Record<string, unknown> = {}
    if (raw) {
      try {
        payload = JSON.parse(raw) as Record<string, unknown>
      } catch {
        // Non-JSON error body — the HTTP status carries the message below.
      }
    }

    if (!response.ok || typeof payload.access_token !== "string") {
      const detail =
        typeof payload.error === "string" ? ` (${payload.error})` : ""
      throw new IdokladApiError(
        `iDoklad: přihlášení k API selhalo, HTTP ${response.status}${detail}. Zkontrolujte IDOKLAD_CLIENT_ID, IDOKLAD_CLIENT_SECRET a IDOKLAD_APPLICATION_ID.`,
        { httpStatus: response.status }
      )
    }

    return payload as unknown as IdokladTokenResponse
  } catch (error) {
    if (error instanceof IdokladApiError) {
      throw error
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new IdokladApiError("iDoklad: požadavek o token vypršel.", {
        cause: error,
      })
    }
    throw new IdokladApiError("iDoklad: požadavek o token selhal.", {
      cause: error,
    })
  } finally {
    clearTimeout(timeout)
  }
}

type IdokladRequestOptions = {
  token: string
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  body?: Record<string, unknown>
  query?: Record<string, string | number | boolean | undefined>
  timeoutMs?: number
}

/**
 * One call against `api.idoklad.cz/v3`. Every endpoint answers with the
 * `{ Data, IsSuccess, Message, ... }` envelope; the caller gets `Data` and a
 * thrown {@link IdokladApiError} carrying iDoklad's own `Message` otherwise.
 */
export const requestIdokladJson = async <T>(
  path: string,
  options: IdokladRequestOptions
): Promise<T> => {
  if (!path.startsWith("/")) {
    throw new Error("iDoklad API path must be absolute")
  }

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) {
      query.set(key, String(value))
    }
  }
  const queryString = query.toString()
  const url = `${IDOKLAD_API_URL}${path}${queryString ? `?${queryString}` : ""}`

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)

  try {
    const response = await fetch(url, {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${options.token}`,
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    })

    const raw = await response.text()
    let payload: Partial<IdokladEnvelope<T>> = {}
    if (raw) {
      try {
        payload = JSON.parse(raw) as IdokladEnvelope<T>
      } catch (error) {
        throw new IdokladApiError(
          `iDoklad: neplatná odpověď serveru (HTTP ${response.status}).`,
          { httpStatus: response.status, cause: error }
        )
      }
    }

    if (!response.ok || payload.IsSuccess === false) {
      const message =
        typeof payload.Message === "string" && payload.Message.trim().length
          ? payload.Message
          : `HTTP ${response.status}`
      throw new IdokladApiError(`iDoklad: ${message}`, {
        httpStatus: response.status,
        errorCode:
          typeof payload.ErrorCode === "number" ? payload.ErrorCode : undefined,
      })
    }

    return payload.Data as T
  } catch (error) {
    if (error instanceof IdokladApiError) {
      throw error
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new IdokladApiError(
        "iDoklad: požadavek vypršel; výsledek není známý.",
        { cause: error }
      )
    }
    throw new IdokladApiError("iDoklad: požadavek selhal.", { cause: error })
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * The shape of a Medusa order this module maps from. Deliberately loose —
 * the orchestrator queries with `query.graph` and everything arrives as `any`;
 * the mapping functions below are the single place that names what they read.
 */
export type InvoiceOrderInput = {
  id: string
  display_id?: number | string
  email?: string | null
  currency_code?: string | null
  total?: unknown
  shipping_total?: unknown
  items?: Array<{
    title?: string | null
    product_title?: string | null
    product_id?: string | null
    variant_id?: string | null
    metadata?: Record<string, unknown> | null
    quantity?: unknown
    total?: unknown
  }> | null
  shipping_methods?: Array<{ name?: string | null }> | null
  billing_address?: AddressLike | null
  shipping_address?: AddressLike | null
  customer?: { first_name?: string | null; last_name?: string | null } | null
  /* Firemní nákup: IČO a DIČ pod klíči `firma_ico` a `firma_dic`.
     Obchod je ukládá do metadat KOŠÍKU, protože `StoreAddAddress` v Meduse
     metadata nemá a tiše je zahodí; z košíku se přenesou do objednávky. */
  metadata?: Record<string, unknown> | null
}

type AddressLike = {
  first_name?: string | null
  last_name?: string | null
  company?: string | null
  address_1?: string | null
  address_2?: string | null
  city?: string | null
  postal_code?: string | null
  country_code?: string | null
  phone?: string | null
}

const fullName = (address?: AddressLike | null): string =>
  [address?.first_name, address?.last_name].filter(Boolean).join(" ").trim()

/**
 * The customer as an iDoklad contact. `CompanyName` is the only required
 * field and doubles as the display name, so a private person's contact is
 * simply named "Jana Nováková".
 *
 * ## Firemní nákup
 *
 * Zaškrtne-li zákazník v pokladně „nakupuji na firmu", uloží obchod IČO
 * a DIČ do metadat adresy a odsud jdou na doklad. Bez nich není faktura
 * pro firmu použitelná — účetní ji neuzná a zjistí se to až měsíce po
 * objednávce.
 *
 * DPH to nemění: obchod je neplátce (viz mapování o kus níž), takže DIČ
 * odběratele je na dokladu údaj, ne sazba. Až se to změní, je to jedno
 * místo, kde na to sáhnout.
 */
export const buildContactPayload = (
  order: InvoiceOrderInput,
  countryId?: number
): IdokladContactPayload => {
  const address = order.billing_address ?? order.shipping_address ?? {}
  const name =
    truncate(address.company, 200) ||
    truncate(fullName(address), 200) ||
    truncate(fullName({ ...order.customer }), 200) ||
    truncate(order.email, 200) ||
    "Zákazník e-shopu"

  const street = [address.address_1, address.address_2]
    .filter(Boolean)
    .join(", ")

  const meta = (order.metadata ?? {}) as Record<string, unknown>
  const ico = typeof meta.firma_ico === "string" ? meta.firma_ico.trim() : ""
  const dic = typeof meta.firma_dic === "string" ? meta.firma_dic.trim() : ""

  return {
    CompanyName: name,
    ...(ico ? { IdentificationNumber: truncate(ico, 16) } : {}),
    ...(dic ? { VatIdentificationNumber: truncate(dic, 16) } : {}),
    ...(order.email ? { Email: truncate(order.email, 254) } : {}),
    ...(address.first_name ? { Firstname: truncate(address.first_name, 50) } : {}),
    ...(address.last_name ? { Surname: truncate(address.last_name, 50) } : {}),
    ...(street ? { Street: truncate(street, 100) } : {}),
    ...(address.city ? { City: truncate(address.city, 50) } : {}),
    ...(address.postal_code
      ? { PostalCode: truncate(address.postal_code, 11) }
      : {}),
    ...(address.phone ? { Mobile: truncate(address.phone, 20) } : {}),
    ...(countryId ? { CountryId: countryId } : {}),
  }
}

/**
 * The VAT mapping, in one place (sprint brief §C.2).
 *
 * majitelka is not a VAT payer (neplátce DPH — FINISHINGTODOLIST §1), so the
 * default is `VatRateType: Zero`: the agenda is configured as a non-payer and
 * the document goes out with no VAT whatsoever. Should she ever register,
 * `IDOKLAD_VAT_PAYER=true` switches the lines to the basic rate while keeping
 * `PriceType: WithVat` — storefront prices are final consumer prices either
 * way, so the gross amounts never change, only how iDoklad splits them.
 */
export const vatRateTypeFor = (vatPayer: boolean): number =>
  vatPayer ? VAT_RATE_TYPE_BASIC : VAT_RATE_TYPE_ZERO

/** Jedna faktura = jeden řádek na danou částku (záloha/doplatek u zakázky). */
export const singleInvoiceLine = (
  name: string,
  amount: number,
  vatPayer: boolean
): IdokladInvoiceItemPayload => invoiceLine(name, 1, amount, vatPayer)

const invoiceLine = (
  name: string,
  amount: number,
  unitPrice: number,
  vatPayer: boolean,
  unit?: string
): IdokladInvoiceItemPayload => ({
  Name: truncate(name, 200) || "Položka",
  Amount: amount,
  UnitPrice: unitPrice,
  ...(unit ? { Unit: unit } : {}),
  PriceType: PRICE_TYPE_WITH_VAT,
  VatRateType: vatRateTypeFor(vatPayer),
  IsTaxMovement: false,
  DiscountPercentage: 0,
  ItemType: ITEM_TYPE_NORMAL,
})

/**
 * Order lines → invoice lines, guaranteed to sum to the order total.
 *
 * Discounts are already inside each item's `total`, so the per-unit price is
 * `total / quantity` rounded to haléře — and because that rounding can drift a
 * few haléřů from the order total, a final "Zaokrouhlení" line absorbs the
 * difference. The invoice always says exactly what the customer paid.
 *
 * Balné (od 12. 10. 2026) je vlastní položka u každého výrobku
 * (lib/packaging.ts) — na faktuře stojí hned pod svým výrobkem jako
 * „Balné — <název>". Doprava je jeden řádek „Poštovné — <způsob>"; dřívější
 * „vybalování" balného z poštovného je pryč (balné v poštovném nikdy nebylo).
 */
export const buildInvoiceItems = (
  order: InvoiceOrderInput,
  vatPayer: boolean
): IdokladInvoiceItemPayload[] => {
  const lines: IdokladInvoiceItemPayload[] = []
  /*
   * Balné JEDNOU položkou dole (20. 11. 2026, majitelka po první ostré
   * objednávce: „pod každým výrobkem rozepsané balné … aby se sečetlo a bylo
   * jako jedna položka Balné až dole"). Jen na faktuře — košík i objednávka
   * dál nesou balné u každého výrobku. Nulové balné se nevypisuje.
   */
  let balne = 0

  for (const item of withPackagingUnderProducts(order.items ?? [])) {
    if (isPackagingLine(item as never)) {
      balne += toAmount(item.total)
      continue
    }
    const quantity = Math.max(1, Math.trunc(toAmount(item.quantity)) || 1)
    const total = toAmount(item.total)
    lines.push(
      invoiceLine(
        item.product_title || item.title || "Položka",
        quantity,
        round2(total / quantity),
        vatPayer,
        "ks"
      )
    )
  }

  if (round2(balne) > 0) {
    lines.push(invoiceLine(PACKAGING_TITLE, 1, round2(balne), vatPayer))
  }

  const shippingTotal = round2(toAmount(order.shipping_total))
  if (shippingTotal > 0) {
    const methodName = (order.shipping_methods ?? [])[0]?.name
    lines.push(
      invoiceLine(
        methodName ? `Poštovné — ${methodName}` : "Poštovné",
        1,
        shippingTotal,
        vatPayer
      )
    )
  }

  const orderTotal = round2(toAmount(order.total))
  const linesTotal = round2(
    lines.reduce((sum, line) => sum + line.UnitPrice * line.Amount, 0)
  )
  const drift = round2(orderTotal - linesTotal)
  if (Math.abs(drift) >= 0.01 && lines.length) {
    lines.push(invoiceLine("Zaokrouhlení", 1, drift, vatPayer))
  }

  return lines
}

type InvoicePayloadInput = {
  order: InvoiceOrderInput
  defaults: IdokladInvoiceDefault
  partnerId: number
  vatPayer: boolean
  paymentOptionId?: number
  numericSequenceId?: number
  currencyId?: number
  /** Vlastní položky (záloha/doplatek u zakázky) místo rozpadu objednávky. */
  items?: IdokladInvoiceItemPayload[]
  /** Vlastní popis dokladu (jinak „Objednávka #X"). */
  description?: string
  /** Účet agendy v měně dokladu (u koruny se nepředává). */
  bankAccount?: IdokladBankAccount | null
  /** Kurz z lístku iDokladu; bez něj by euro na dokladu platilo 1:1. */
  exchangeRate?: IdokladExchangeRate | null
}

/**
 * Česká, nebo evropská faktura.
 *
 * iDoklad jinak než česky neumí přeložit položky — umí jen tiskovou sestavu
 * (nadpisy, popisky: cs, sk, en, de) a účet. Zákazník mimo Česko (podle jazyka
 * objednávky, tedy země z přepínače) nebo platba v cizí měně proto dostane
 * „evropskou" fakturu: sestavu v jeho jazyce (polsky iDoklad neumí → anglicky)
 * a účet ve tvaru IBAN + SWIFT. Účet se bere z `IDOKLAD_EU_IBAN` /
 * `IDOKLAD_EU_SWIFT` (eurový účet, pokud ho majitelka má), jinak z výchozího
 * účtu agendy. Názvy položek zůstávají česky.
 */
export const invoiceFlavourFor = (
  order: Pick<InvoiceOrderInput, "metadata" | "billing_address" | "shipping_address" | "currency_code">
): { european: boolean; reportLanguage: number } => {
  /* Faktura v jazyce ZEMĚ (slovensky, německy…), ne e-mailu — lib/email-locale. */
  const locale = orderLanguageOf(order as any)
  const foreignCurrency = String(order.currency_code ?? "czk").toLowerCase() !== "czk"
  const european = locale !== "cs" || foreignCurrency
  const reportLanguage = !european
    ? REPORT_LANGUAGE_CZ
    : locale === "sk"
      ? REPORT_LANGUAGE_SK
      : locale === "de"
        ? REPORT_LANGUAGE_DE
        : locale === "cs"
          ? REPORT_LANGUAGE_CZ
          : REPORT_LANGUAGE_EN
  return { european, reportLanguage }
}

/**
 * Bankovní spojení agendy pro měnu dokladu.
 *
 * majitelka má v iDokladu dva účty — korunový a eurový. Eurová faktura musí nést
 * ten eurový, jinak zákazník pošle eura na korunový účet a banka je převede
 * svým kurzem. Vybírá se podle měny; výchozí účet měny má přednost.
 */
export const pickBankAccount = (
  accounts: IdokladBankAccount[],
  currencyId: number | undefined
): IdokladBankAccount | undefined => {
  if (!currencyId) return undefined
  const shoda = accounts.filter((ucet) => ucet.CurrencyId === currencyId)
  return shoda.find((ucet) => ucet.IsDefault) ?? shoda[0]
}

/*
 * Bankovní spojení na KAŽDÉ faktuře (20. 11. 2026, první ostrá objednávka:
 * „na faktuře chybí číslo účtu"). Dřív se posílalo jen u eurové faktury,
 * korunová měla účet „/". A `BankId` nesl id ÚČTU, kdežto iDoklad čeká id
 * BANKY z číselníku (u účtů agendy je to `BankId`, např. 19).
 *
 * Odkud: účet v měně dokladu (`account`), jinak výchozí účet agendy z výchozí
 * faktury (`defaults` — korunový). Eurový IBAN z prostředí jen u eurové
 * faktury, ať se na korunovou nedostane.
 */
const bankovniSpojeni = (
  defaults: IdokladInvoiceDefault,
  account: IdokladBankAccount | null | undefined,
  european: boolean
): Pick<IdokladInvoicePayload, "BankId" | "Iban" | "Swift" | "AccountNumber"> => {
  const iban = (
    account?.Iban ||
    (european ? process.env.IDOKLAD_EU_IBAN : "") ||
    (account ? "" : defaults.Iban) ||
    ""
  ).replace(/\s+/g, "")
  const swift = (
    account?.Swift ||
    (european ? process.env.IDOKLAD_EU_SWIFT : "") ||
    (account ? "" : defaults.Swift) ||
    ""
  ).trim()
  const accountNumber = account ? account.AccountNumber : defaults.AccountNumber
  const bankId = account ? account.BankId : defaults.BankId
  return {
    ...(bankId ? { BankId: bankId } : {}),
    ...(accountNumber ? { AccountNumber: truncate(accountNumber, 50) } : {}),
    ...(iban ? { Iban: truncate(iban, 50) } : {}),
    ...(swift ? { Swift: truncate(swift, 11) } : {}),
  }
}

export const buildInvoicePayload = (
  input: InvoicePayloadInput
): IdokladInvoicePayload => {
  const { order, defaults } = input
  const today = pragueDate()
  const variableSymbol = toVariableSymbol(order.display_id)

  return {
    CurrencyId: input.currencyId ?? defaults.CurrencyId,
    DateOfIssue: today,
    DateOfTaxing: today,
    DateOfMaturity: defaults.DateOfMaturity || today,
    Description:
      input.description || `Objednávka #${order.display_id ?? order.id}`,
    DocumentSerialNumber: defaults.DocumentSerialNumber,
    // EET has been abolished; the flag stays required by the API.
    IsEet: false,
    IsIncomeTax: defaults.IsIncomeTax ?? true,
    Items:
      input.items ??
      buildInvoiceItems(order, input.vatPayer),
    NumericSequenceId: input.numericSequenceId ?? defaults.NumericSequenceId,
    OrderNumber: truncate(order.display_id ?? "", 25) || undefined,
    PartnerId: input.partnerId,
    PaymentOptionId: input.paymentOptionId ?? defaults.PaymentOptionId,
    ...(variableSymbol ? { VariableSymbol: variableSymbol } : {}),
    Note: "Vystaveno automaticky e-shopem Demo Shop.",
    ...(input.exchangeRate
      ? {
          ExchangeRate: input.exchangeRate.ExchangeRateValue,
          ExchangeRateAmount: input.exchangeRate.Amount,
        }
      : {}),
    ...invoiceFlavourPayload(order, defaults, input.bankAccount),
  }
}

const invoiceFlavourPayload = (
  order: InvoiceOrderInput,
  defaults: IdokladInvoiceDefault,
  bankAccount?: IdokladBankAccount | null
): Partial<IdokladInvoicePayload> => {
  const flavour = invoiceFlavourFor(order)
  /* Účet se mění podle MĚNY, jazyk sestavy podle země — eurová faktura pro
     Čecha jede na eurový účet, korunová pro Slováka na korunový. */
  return {
    ReportLanguage: flavour.reportLanguage,
    ...bankovniSpojeni(defaults, bankAccount, flavour.european),
  }
}

const normalized = (value: unknown): string =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()

/**
 * Which of the agenda's payment options (způsoby úhrady) an order should carry.
 * Matched by name because the ids are per-agenda: dobírka orders look for
 * "dobírk…", online payments prefer "kart…" (card) and fall back to
 * "převod…" (bank transfer); anything unmatched keeps the agenda default.
 */
export const pickPaymentOptionId = (
  options: IdokladPaymentOption[],
  input: { cod: boolean; defaultId?: number }
): number | undefined => {
  const byNeedle = (needle: string): number | undefined =>
    options.find(
      (option) =>
        normalized(option.Name).includes(needle) ||
        normalized(option.Code).includes(needle)
    )?.Id

  /* Agenda majitelka má názvy ANGLICKY („Credit card", „Bank transfer", „Cash
     on delivery" — změřeno 20. 11. 2026), české výrazy nic nenašly a každá
     faktura dostala výchozí „Převodem", i placená kartou. Obojí jazyky. */
  if (input.cod) {
    return byNeedle("dobirk") ?? byNeedle("on delivery") ?? input.defaultId
  }

  return (
    byNeedle("kart") ??
    byNeedle("card") ??
    byNeedle("prevod") ??
    byNeedle("transfer") ??
    input.defaultId
  )
}
