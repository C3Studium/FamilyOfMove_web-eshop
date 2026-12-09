# Knihovny a cizí služby

Každá služba je nepovinná: bez svých proměnných se jen vypne a zapíše to do logu.
Názvy proměnných: `docs/PROMENNE.md`.

## Služby a API

| Služba | K čemu | Kde v kódu | Co zařídit |
| --- | --- | --- | --- |
| **Railway** | hosting (backend, storefront, Postgres, Redis) | `.railway/railway.ts` | účet, propojit GitHub; `docs/RAILWAY.md` |
| **GitHub Packages** | privátní balík `@c3studium/valecms` | `storefront/.npmrc` | token `read:packages` → `GITHUB_PACKAGES_TOKEN` |
| **Supabase** | databáze a fotky Studia | `storefront/src/lib/valecms.*` | projekt v EU, bucket `cms-media`, migrace |
| **Cloudflare R2** | fotky výrobků, štítky, PDF | `backend/src/modules/minio-file` | bucket (jurisdikce EU), API token jen na bucket, vlastní doména |
| **Resend** | e-maily zákazníkům i obchodu | `backend/src/modules/resend` | ověřená doména, webhook `/hooks/newsletter-events` |
| **ComGate** | karta, Apple/Google Pay, převod | `backend/src/modules/comgate` | smlouva; notifikační URL `https://<backend>/hooks/payment/pp_comgate_comgate` |
| **iDoklad** | faktury, zálohy, dobropisy | `backend/src/modules/idoklad` | client id + secret, webhook `/hooks/idoklad` |
| **Česká pošta nAPI (B2B)** | podání, štítky, sledování, ceny do zahraničí | `modules/ceskaPostaFulfillment`, `lib/shipping-label`, `lib/parcel-tracking` | smlouva + API údaje; zkoušet jen na b2b-test, podání je nevratné |
| **Balíkovna** | výdejní místa (veřejný seznam) | `lib/balikovna-points.ts`, pokladna | nic |
| **Packeta** | starší výdejny, vypnuté | `modules/zasilkovnaFulfillment` | jen když ji obchod chce |
| **ČNB** | kurzy pro cizí měny | `lib/cnb-rates.ts`, `jobs/sync-currency-prices.ts` | nic |
| **Mapy.com** | našeptávání adres | `storefront/src/app/api/adresa` | klíč zdarma |
| **Google Translate** | názvy výrobků v cizojazyčných e-mailech | `lib/google-translate.ts` | klíč Cloud Translation v2 |
| **Google Analytics** | měření se souhlasem (Consent Mode) | `storefront/src/modules/analytics` | Measurement ID |
| **Ahrefs Web Analytics** | měření bez cookies | `modules/analytics/ahrefs-analytics.tsx` | ověření domény; předání mimo EU = doložky |

## Hlavní knihovny

| Část | Knihovny |
| --- | --- |
| Backend | Medusa 2.18 (framework, admin, workflows), React Email + Resend, pdf-lib + fontkit (PDF), minio (S3/R2), zod, dnd-kit, xml2js, jsonwebtoken |
| Admin | Medusa UI 4, TanStack Query, React Router, Vite |
| Storefront | Next.js 15 (App Router), React 19, Medusa JS SDK, `@c3studium/valecms` (Studio), framer-motion, Headless UI, Radix Accordion, Sass + Tailwind (jen Medusa UI) |
| Testy | Jest (backend), `node --test` (storefront), Playwright (e2e), sandbox s vestavěným Postgresem |

## Webhooky, které musí být zvenku vidět

| Cesta na backendu | Kdo volá |
| --- | --- |
| `/hooks/payment/pp_comgate_comgate` | ComGate |
| `/hooks/idoklad` | iDoklad (podpis HMAC, `IDOKLAD_WEBHOOK_SECRET`) |
| `/hooks/newsletter-events` | Resend (`RESEND_WEBHOOK_SECRET`) |
| `/hooks/provoz` | storefront (chyby webu, `ADMIN_BRIDGE_SECRET`) |
| `/hooks/parovani` | storefront (kontrola spárování adres) |
