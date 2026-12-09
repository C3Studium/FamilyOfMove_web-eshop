console.log('[Constants] Loading constants.ts...')
console.log('[Constants] Current working directory:', process.cwd())
console.log('[Constants] NODE_ENV:', process.env.NODE_ENV)

import { loadEnv } from '@medusajs/framework/utils'

import { assertValue } from '../utils/assert-value'

console.log('[Constants] About to load environment...')
loadEnv(process.env.NODE_ENV || 'development', process.cwd())
console.log('[Constants] Environment loaded')
console.log('[Constants] DATABASE_URL present:', !!process.env.DATABASE_URL)
console.log('[Constants] JWT_SECRET present:', !!process.env.JWT_SECRET)
console.log('[Constants] COOKIE_SECRET present:', !!process.env.COOKIE_SECRET)

/**
 * Is development environment
 */
export const IS_DEV = process.env.NODE_ENV === 'development'

/**
 * Public URL for the backend
 */
export const BACKEND_URL = process.env.BACKEND_PUBLIC_URL ?? process.env.RAILWAY_PUBLIC_DOMAIN_VALUE ?? 'http://localhost:9000'
/**
 * Storefront URLs come from `lib/storefront-url.ts`, not from here.
 *
 * There was a `STOREFRONT_URL` const at this spot with nothing using it and
 * two things wrong with it: it fell back to `RAILWAY_PUBLIC_DOMAIN_VALUE`,
 * which is the *backend* domain, and then to `localhost:3000`. Either would
 * have produced a plausible-looking link to the wrong place, in an e-mail,
 * where nobody would notice until a customer did. Removed rather than fixed,
 * so there stays exactly one way to build a customer-facing URL.
 */

/**
 * Database URL for Postgres instance used by the backend
 */
console.log('[Constants] About to assert DATABASE_URL...')
export const DATABASE_URL = (() => {
  try {
    const url = assertValue(
      process.env.DATABASE_URL,
      'Environment variable for DATABASE_URL is not set',
    )
    console.log('[Constants] DATABASE_URL asserted successfully')
    return url
  } catch (error) {
    console.error('[Constants] FAILED to assert DATABASE_URL:', error)
    throw error
  }
})()

/**
 * (optional) Redis URL for Redis instance used by the backend
 */
export const REDIS_URL = process.env.REDIS_URL;

/**
 * Admin CORS origins
 */
export const ADMIN_CORS = process.env.ADMIN_CORS;

/**
 * Auth CORS origins
 */
export const AUTH_CORS = process.env.AUTH_CORS;

/**
 * Store/frontend CORS origins
 */
export const STORE_CORS = process.env.STORE_CORS;

/**
 * JWT Secret used for signing JWT tokens
 */
console.log('[Constants] About to assert JWT_SECRET...')
export const JWT_SECRET = (() => {
  try {
    const secret = assertValue(
      process.env.JWT_SECRET,
      'Environment variable for JWT_SECRET is not set',
    )
    console.log('[Constants] JWT_SECRET asserted successfully')
    return secret
  } catch (error) {
    console.error('[Constants] FAILED to assert JWT_SECRET:', error)
    throw error
  }
})()

/**
 * Jak dlouho platí přihlášení.
 *
 * ## Past, do které tenhle obchod spadl
 *
 * `jsonwebtoken` čte `expiresIn` dvěma způsoby: ČÍSLO bere jako sekundy,
 * ale ŘETĚZEC bez jednotky posílá do knihovny `ms`, která ho čte jako
 * MILISEKUNDY. Proměnné prostředí jsou vždycky řetězce — takže
 * `JWT_EXPIRES_IN=604800`, napsané v dobré víře jako „sedm dní v sekundách",
 * znamená 604800 ms, tedy 604 sekund.
 *
 * Naměřeno na produkci: token vrácený z `/auth/customer/emailpass` měl
 * exp − iat = 604 s. Zákazníci se odhlašovali po deseti minutách a vypadalo
 * to jako rozbité přihlášení. Ověřeno i opačně, `ms("604800")` vrací
 * 604800 ms; `ms("7d")` vrací 604800000.
 *
 * ## Co s tím dělá tenhle řádek
 *
 * Samé číslice se doplní o `s`, tedy na sekundy — to je význam, který mu
 * dává jsonwebtoken u číselné hodnoty, a jediný, který kdy někdo myslel.
 * Hodnota s jednotkou (`7d`, `30d`, `12h`) prochází beze změny.
 *
 * Je to normalizace, ne domněnka: obojí by se dalo napsat i do Railway, ale
 * past by tam zůstala pro příště a projeví se až u zákazníka.
 */
const jwtExpiresInRaw = (process.env.JWT_EXPIRES_IN ?? '').trim()

export const JWT_EXPIRES_IN = !jwtExpiresInRaw
  ? '30d'
  : /^\d+$/.test(jwtExpiresInRaw)
    ? `${jwtExpiresInRaw}s`
    : jwtExpiresInRaw

/**
 * Cookie secret used for signing cookies
 */
console.log('[Constants] About to assert COOKIE_SECRET...')
export const COOKIE_SECRET = (() => {
  try {
    const secret = assertValue(
      process.env.COOKIE_SECRET,
      'Environment variable for COOKIE_SECRET is not set',
    )
    console.log('[Constants] COOKIE_SECRET asserted successfully')
    return secret
  } catch (error) {
    console.error('[Constants] FAILED to assert COOKIE_SECRET:', error)
    throw error
  }
})()

/**
 * (optional) Minio configuration for file storage
 */
export const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT;
export const MINIO_ACCESS_KEY = process.env.MINIO_ACCESS_KEY;
export const MINIO_SECRET_KEY = process.env.MINIO_SECRET_KEY;
export const MINIO_BUCKET = process.env.MINIO_BUCKET; // Optional, if not set bucket will be called: medusa-media

/**
 * (optional) Cloudflare R2 — nahrazuje MinIO (14. 10. 2026, úspora běžící služby
 * na Railway). Když je vyplněné všech pět, soubory jdou do R2 a MinIO se
 * nepoužije; Medusa unese jen jednoho poskytovatele souborů naráz.
 * R2_ENDPOINT je S3 API účtu (bez názvu bucketu), R2_PUBLIC_URL vlastní doména
 * bucketu — ta se zapisuje do adres souborů v databázi.
 */
export const R2_ENDPOINT = process.env.R2_ENDPOINT;
export const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
export const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
export const R2_BUCKET = process.env.R2_BUCKET;
export const R2_PUBLIC_URL = process.env.R2_PUBLIC_URL?.replace(/\/+$/, "");
/** Soukromý bucket pro doklady s osobními údaji (lib/private-files.ts); prázdné = vše veřejně jako dřív. */
export const R2_PRIVATE_BUCKET = process.env.R2_PRIVATE_BUCKET?.trim() || undefined;

/**
 * (optional) Resend API Key and from Email - do not set if using SendGrid
 */
export const RESEND_API_KEY = process.env.RESEND_API_KEY;
export const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM;

/**
 * (optionl) SendGrid API Key and from Email - do not set if using Resend
 */
export const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY;
export const SENDGRID_FROM_EMAIL = process.env.SENDGRID_FROM_EMAIL || process.env.SENDGRID_FROM;

/**
 * Adresa redakčního systému — Studio ValeCMS ve storefrontu.
 *
 * Nahradilo Sanity. Backend do CMS nesynchronizuje nic a nemá tam přístup:
 * produkty, ceny, sklad, objednávky, kurzy i recenze drží Medusa, redakční
 * texty a fotky drží CMS, a ta hranice je celý důvod, proč se sem po Sanity
 * vrátila jediná proměnná místo tří. Slouží jen k odkazu z administrace.
 *
 * Bez ní se položka v menu nezobrazí — viz `src/admin/routes/obsah`.
 */
export const CMS_STUDIO_URL = process.env.CMS_STUDIO_URL;

/**
 * (optional) Segment Writing API Key - For tracking user events and important data for the commerce
 */
export const SEGMENT_WRITE_KEY = process.env.SEGMENT_WRITE_KEY;

/**
 * (optional) Stripe API key and webhook secret
 */
export const STRIPE_API_KEY = process.env.STRIPE_API_KEY;
export const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

/**
 * Worker mode
 */
export const WORKER_MODE =
  (process.env.MEDUSA_WORKER_MODE as 'worker' | 'server' | 'shared' | undefined) ?? 'shared'

/**
 * Disable Admin
 */
export const SHOULD_DISABLE_ADMIN = process.env.MEDUSA_DISABLE_ADMIN === 'true'

/**
 * (optional) Comgate payment provider configuration
 */
export const COMGATE_MERCHANT = process.env.COMGATE_MERCHANT
export const COMGATE_SECRET = process.env.COMGATE_SECRET
export const COMGATE_TEST = process.env.COMGATE_TEST
export const COMGATE_COUNTRY = process.env.COMGATE_COUNTRY || 'CZ'
export const COMGATE_CURRENCY = process.env.COMGATE_CURRENCY || 'CZK'
export const COMGATE_METHOD = process.env.COMGATE_METHOD || 'ALL'

/**
 * Legacy — Packeta is being retired (WorkflowPlan.md D8). Kept only so the
 * dormant provider keeps compiling; do not use it in new code.
 */
export const PACKETA_API_KEY = process.env.PACKETA_API_KEY

/**
 * (optional) Merchant notification recipients — WorkflowPlan.md D7.
 *
 * DEV receives technical failures (carrier/API errors, e-mail delivery
 * failures), OWNER receives business events (new paid order, balance received,
 * payment problems, stock digest, reviews). The daily summary goes to both.
 *
 * Both are deliberately optional: an empty value means the notification is
 * skipped with a logged warning, never a crash.
 */
export const DEV_NOTIFICATION_EMAIL = process.env.DEV_NOTIFICATION_EMAIL
export const OWNER_NOTIFICATION_EMAIL = process.env.OWNER_NOTIFICATION_EMAIL

/**
 * (optional) Balíkovna / Česká pošta B2B fulfilment provider — WorkflowPlan.md
 * D8, implemented in P4-1/P4-2.
 *
 * Names confirmed against the nAPI (B2BZasilka) REST interface: an API token
 * (UUID), a base64 secret used to sign each request, and the ID CČK from the
 * contract. All three are generated in Správa B2B profilu.
 *
 * While any of these are absent the provider runs in record-only mode: it
 * records the parcel without calling the carrier, so one-click shipping never
 * blocks on missing configuration — and dispatch then requires her explicit
 * „Zásilku jsem předala dopravci" confirmation (A1).
 *
 * The older POLService API is deliberately not used: it authenticates with
 * PostSignum client certificates, which would mean mounting cert and key files
 * into the container.
 */
export const BALIKOVNA_API_URL = process.env.BALIKOVNA_API_URL
export const BALIKOVNA_API_TOKEN = process.env.BALIKOVNA_API_TOKEN
export const BALIKOVNA_API_SECRET = process.env.BALIKOVNA_API_SECRET

/**
 * Čtyři různá čísla, ne jedno.
 *
 * Tohle je místo, kde se dá snadno sáhnout vedle, protože ČP je v e-mailech
 * nazývá zaměnitelně „vaše číslo". Ve skutečnosti jsou to čtyři nezávislé
 * identifikátory a `parcelService` odmítne podání, když se kterýkoli neshoduje:
 *
 * | proměnná          | co to je              | příklad     |
 * | ----------------- | --------------------- | ----------- |
 * | `CUSTOMER_ID`     | technologické číslo   | `U124`      |
 * | `POST_CODE`       | podací pošta (PSČ)    | `10003`     |
 * | `CONTRACT_NUMBER` | ID centrálního číslaCČK | `<číslo smlouvy>` |
 * | `LOCATION_NUMBER` | provozovna ke smlouvě | `195`       |
 *
 * `LOCATION_NUMBER` se nezadává od oka — vrací ho
 * `GET /ZSKService/v1/location/idContract/<CONTRACT_NUMBER>`.
 */
export const BALIKOVNA_API_CUSTOMER_ID = process.env.BALIKOVNA_API_CUSTOMER_ID
export const BALIKOVNA_API_POST_CODE = process.env.BALIKOVNA_API_POST_CODE
export const BALIKOVNA_API_CONTRACT_NUMBER = process.env.BALIKOVNA_API_CONTRACT_NUMBER
export const BALIKOVNA_API_LOCATION_NUMBER = process.env.BALIKOVNA_API_LOCATION_NUMBER

/**
 * (optional) iDoklad invoicing — FINISHINGTODOLIST §1.
 *
 * Client id + secret are generated in the iDoklad app itself: Nastavení →
 * Aplikace → záložka API → „Vygenerovat" — and those two are sufficient: the
 * legacy token endpoint accepts them alone (probed 2026-08-14) and the module
 * uses it when no application id is set. The optional application id comes
 * from the iDoklad Developer portal (https://developer.idoklad.cz) and
 * switches token requests to the newer v2 endpoint the current docs describe.
 *
 * While client id/secret are absent the module is not registered and every
 * invoicing entry point is a logged no-op — checkout never depends on it.
 *
 * IDOKLAD_VAT_PAYER stays unset (false): majitelka is not a VAT payer (neplátce
 * DPH), documents go out without VAT. IDOKLAD_NUMERIC_SEQUENCE_ID optionally
 * pins the číselná řada; unset means the agenda default, and the production
 * sequence is chosen only at go-live.
 */
export const IDOKLAD_CLIENT_ID = process.env.IDOKLAD_CLIENT_ID
export const IDOKLAD_CLIENT_SECRET = process.env.IDOKLAD_CLIENT_SECRET
export const IDOKLAD_APPLICATION_ID = process.env.IDOKLAD_APPLICATION_ID
export const IDOKLAD_VAT_PAYER = process.env.IDOKLAD_VAT_PAYER
export const IDOKLAD_NUMERIC_SEQUENCE_ID = process.env.IDOKLAD_NUMERIC_SEQUENCE_ID
/**
 * iDoklad has no sandbox environment: testing means a *separate* trial/free
 * iDoklad account whose own client id/secret go into the vars above. This
 * flag is purely informational — set it while those test credentials are in
 * place so the admin widget labels invoices as going to the test agenda.
 */
export const IDOKLAD_TEST_MODE = process.env.IDOKLAD_TEST_MODE
/**
 * iDoklad webhooky (hlášení o úhradách faktur → automatické „Peníze přišly"
 * u dobírky). Dva údaje, oba z Developer portálu (developer.idoklad.cz), kde
 * se webhook zakládá s cílovou URL `<BACKEND_PUBLIC_URL>/hooks/idoklad`:
 *
 * - `IDOKLAD_WEBHOOK_SECRET` — secret token webhooku. iDoklad jím podepisuje
 *   každé doručení (`X-idoklad-signature: sha256=<HMAC>`); je to jediný důkaz
 *   původu. Bez něj route odpovídá 503 a dobírky se párují jen tlačítkem.
 * - `IDOKLAD_WEBHOOK_PUBLIC_ID` — PublicId (GUID) webhooku. Potřeba jen
 *   k přihlášení agendy: `POST /admin/idoklad/webhooks` zavolá
 *   `POST /v3/Webhooks { PublicId, EntityType: 0, ActionType: 4 }`.
 *
 * Routes read process.env directly (this module asserts DATABASE_URL at
 * import, which unit tests must not inherit); these exports document the vars.
 */
export const IDOKLAD_WEBHOOK_SECRET = process.env.IDOKLAD_WEBHOOK_SECRET
export const IDOKLAD_WEBHOOK_PUBLIC_ID = process.env.IDOKLAD_WEBHOOK_PUBLIC_ID

/**
 * Shared secret for the „Otevřít web jako admin" handover
 * (`lib/admin-bridge-token.ts`).
 *
 * Must hold the SAME value in the storefront's own `ADMIN_BRIDGE_SECRET` —
 * one side signs, the other verifies. Unset on either side means the bridge
 * is simply off: the admin endpoint answers 503 and the storefront trusts no
 * token, which is the correct failure. Never falls back to a default; a
 * shipped default secret would let anyone mint an admin bar for themselves.
 */
export const ADMIN_BRIDGE_SECRET = process.env.ADMIN_BRIDGE_SECRET
