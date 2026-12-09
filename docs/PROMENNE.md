# Proměnné prostředí

Jen názvy a význam. Hodnoty patří do `backend/.env`, `storefront/.env.local` a do Railway —
nikdy do gitu. „Stejné“ = musí být totožné v obou službách.

## Povinné

| Proměnná | Kde | Význam |
| --- | --- | --- |
| `DATABASE_URL` | backend | Postgres (na Railway odkaz na službu) |
| `JWT_SECRET`, `COOKIE_SECRET` | backend | podpisy; **po spuštění neměnit** — přestanou platit odkazy v e-mailech |
| `ADMIN_CORS`, `STORE_CORS`, `AUTH_CORS` | backend | povolené adresy adminu a obchodu, oddělené čárkou |
| `BACKEND_PUBLIC_URL` | obě | veřejná adresa backendu **i s `https://`** |
| `STOREFRONT_PUBLIC_URL` | backend | veřejná adresa obchodu |
| `NEXT_PUBLIC_MEDUSA_BACKEND_URL` | storefront | veřejná adresa backendu pro prohlížeč |
| `NEXT_PUBLIC_BASE_URL` | storefront | adresa obchodu (sitemap, odkazy, sdílení) |
| `NEXT_PUBLIC_DEFAULT_REGION` | storefront | výchozí země, `cz` |
| `REVALIDATE_SECRET` | obě, stejné | okamžitá obnova katalogu; bez něj obchod ukazuje stará data |
| `ADMIN_BRIDGE_SECRET` | obě, stejné | lišta administrátora na webu a hlášení chyb |
| `GITHUB_PACKAGES_TOKEN` | storefront | instalace `@c3studium/valecms` |

## Doporučené na Railway

| Proměnná | Kde | Význam |
| --- | --- | --- |
| `REDIS_URL` | backend | fronty a události; bez něj jen v paměti |
| `MEDUSA_WORKER_MODE=shared` | backend | server i úlohy v jednom procesu (`WORKER_MODE` kód nečte) |
| `MEDUSA_INTERNAL_URL` | storefront | `http://backend.railway.internal:8080` |
| `PORT=8080` | backend | pevný port, na který míří soukromá síť |
| `MALLOC_ARENA_MAX=2` | obě | nižší paměť |
| `JWT_EXPIRES_IN` | backend | délka přihlášení, např. `30d` (s jednotkou!) |
| `CMS_CRON_SECRET` | obě, stejné | denní tep Studia (Supabase se jinak uspí) |
| `SERVICE_PAIR_SECRET` | obě, stejné | nepovinné; jinak se bere `REVALIDATE_SECRET` |

## E-maily

`RESEND_API_KEY`, `RESEND_FROM_EMAIL` (bez nich se neposílá nic), `RESEND_WEBHOOK_SECRET`,
`RESEND_DOMAIN_ID` (hlídka, že se posílá ze správného účtu), `RESEND_DAILY_QUOTA`,
`OWNER_NOTIFICATION_EMAIL` (obchod), `DEV_NOTIFICATION_EMAIL` (poruchy).
`ABANDONED_CART_EMAILS=1` zapne upomínky opuštěných košíků (výchozí vypnuto — sdílí denní
strop Resendu s potvrzeními objednávek; před zapnutím vyčistit staré košíky).

## Soubory

`R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_PUBLIC_URL`
(bez nich `MINIO_*`, jinak místní disk). Doménu fotek zadat i do storefrontu: `NEXT_PUBLIC_MEDIA_HOST`.
`R2_ENDPOINT` i `MINIO_ENDPOINT` berou holého hostitele nebo `https://…` (port 443 přes TLS),
nebo `http://hostitel:port` bez TLS — tak míří na lokální R2 z [LOKALNE.md](LOKALNE.md).
`R2_PRIVATE_BUCKET` (backend) — soukromý bucket pro doklady s osobními údaji; prázdné = vše
veřejně jako dřív ([BEZPECNOST.md](BEZPECNOST.md)).

## Bezpečnost

`STORE_API_PRIVATE=1` (backend) — `/store` a přihlášení zákazníka jen přes server webu
(hlavička se `SERVICE_PAIR_SECRET`, jinak `REVALIDATE_SECRET` — v obou službách stejné).
Zapnout až po nasazení nové verze webu ([BEZPECNOST.md](BEZPECNOST.md)).

Studio na Postgresu a S3 místo Supabase (lokálně to nastaví `node local/stack.mjs env --write`):
`DATABASE_URL` ve storefrontu, `CMS_STORAGE_DRIVER=s3`, `CMS_S3_ENDPOINT`, `CMS_S3_BUCKET`,
`CMS_S3_ACCESS_KEY_ID`, `CMS_S3_SECRET_ACCESS_KEY`, `CMS_S3_REGION`, `CMS_MEDIA_HOST`.

## Platby

`COMGATE_MERCHANT`, `COMGATE_SECRET`, `COMGATE_TEST` (`1` = nanečisto), `COMGATE_METHOD`,
`COMGATE_COUNTRY`, `COMGATE_CURRENCY`. Stripe: `STRIPE_API_KEY`, `STRIPE_WEBHOOK_SECRET`.

## Doprava

`BALIKOVNA_API_URL`, `_TOKEN`, `_SECRET`, `_CUSTOMER_ID`, `_POST_CODE`, `_CONTRACT_NUMBER`,
`_LOCATION_NUMBER` (chybí-li kterákoli, zásilka se jen zaznamená),
`BALIKOVNA_ADDRESS_SERVICE_CODE`, `CP_LETTER_SERVICE_CODE`. Packeta: `PACKETA_API_KEY`,
`PACKETA_DEFAULT_WEIGHT_KG`, `NEXT_PUBLIC_PACKETA_API_KEY`, `NEXT_PUBLIC_PACKETA_SHIPPING_METHOD_ID`.

## Faktury

`IDOKLAD_CLIENT_ID`, `IDOKLAD_CLIENT_SECRET`, `IDOKLAD_VAT_PAYER`, `IDOKLAD_NUMERIC_SEQUENCE_ID`,
`IDOKLAD_EU_IBAN`, `IDOKLAD_EU_SWIFT`, `IDOKLAD_TEST_MODE`, `IDOKLAD_WEBHOOK_SECRET`,
`IDOKLAD_WEBHOOK_PUBLIC_ID`, `IDOKLAD_APPLICATION_ID`.

## Studio

`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
`CMS_STORAGE_DRIVER`, `CMS_MEDIA_BUCKET`, `CMS_MEDIA_HOST`, `CMS_SESSION_SECRET`,
`CMS_IP_HASH_SALT`, `CMS_ADMIN_EMAIL`, `CMS_ADMIN_PASSWORD`, `CMS_MAIL_FROM`,
`NEXT_PUBLIC_CMS_BRAND`, `CMS_STUDIO_URL` (backend). Lokálně bez Supabase: `CMS_FILE_STORE_DIR`.

## Prodávající (záloha do vyplnění administrace)

`SELLER_NAME`, `SELLER_ADDRESS`, `SELLER_ICO`, `SELLER_EMAIL`, `SELLER_PHONE`, `SIDLO_ADRESA`,
`IDENTIFIKACNI_CISLO`.

## Ostatní

`GOOGLE_TRANSLATE_API_KEY`, `GOOGLE_PLACE_ID`, `MAPY_API_KEY`, `CNB_PRICE_MARKUP_PERCENT`,
`NEXT_PUBLIC_GA_MEASUREMENT_ID`, `NEXT_PUBLIC_AHREFS_VERIFICATION`, `PAGESPEED_API_KEY`,
`CLARITY_API_TOKEN`, `NEXT_PUBLIC_CLARITY_PROJECT_ID`, `LEGACY_WORDPRESS_URL`,
`SEGMENT_WRITE_KEY`, `SENDGRID_API_KEY`, `SENDGRID_FROM_EMAIL`.
