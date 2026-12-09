console.log('[Medusa Config] Starting to load medusa-config.js...')
console.log('[Medusa Config] Current working directory:', process.cwd())
console.log('[Medusa Config] NODE_ENV:', process.env.NODE_ENV)

import { loadEnv, Modules, defineConfig } from '@medusajs/framework/utils';

console.log('[Medusa Config] About to import constants from lib/constants...')
import {
  ADMIN_CORS,
  AUTH_CORS,
  BACKEND_URL,
  COOKIE_SECRET,
  DATABASE_URL,
  JWT_SECRET,
  REDIS_URL,
  RESEND_API_KEY,
  RESEND_FROM_EMAIL,
  SENDGRID_API_KEY,
  SENDGRID_FROM_EMAIL,
  SHOULD_DISABLE_ADMIN,
  STORE_CORS,
  STRIPE_API_KEY,
  STRIPE_WEBHOOK_SECRET,
  WORKER_MODE,
  MINIO_ENDPOINT,
  MINIO_ACCESS_KEY,
  MINIO_SECRET_KEY,
  MINIO_BUCKET,
  R2_ENDPOINT,
  R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY,
  R2_BUCKET,
  R2_PUBLIC_URL,
  R2_PRIVATE_BUCKET,
  JWT_EXPIRES_IN,
  SEGMENT_WRITE_KEY,
  COMGATE_MERCHANT,
  COMGATE_SECRET,
  COMGATE_TEST,
  COMGATE_COUNTRY,
  COMGATE_CURRENCY,
  COMGATE_METHOD,
  BALIKOVNA_API_URL,
  BALIKOVNA_API_TOKEN,
  BALIKOVNA_API_SECRET,
  BALIKOVNA_API_CUSTOMER_ID,
  BALIKOVNA_API_POST_CODE,
  BALIKOVNA_API_CONTRACT_NUMBER,
  BALIKOVNA_API_LOCATION_NUMBER,
  IDOKLAD_CLIENT_ID,
  IDOKLAD_CLIENT_SECRET,
  IDOKLAD_APPLICATION_ID,
  IDOKLAD_VAT_PAYER,
  IDOKLAD_NUMERIC_SEQUENCE_ID,
  IDOKLAD_TEST_MODE
} from 'lib/constants';
import { RELOAD_KEEPER_JS } from 'lib/reload-keeper-script';
import { ADMIN_NAV_JS } from 'lib/admin-nav-script';
import { ADMIN_FAVICON_HREF, ADMIN_TITLE, ADMIN_TITLE_JS } from 'lib/admin-branding';
console.log('[Medusa Config] Constants imported successfully')
console.log('[Medusa Config] DATABASE_URL present:', !!DATABASE_URL)
console.log('[Medusa Config] JWT_SECRET present:', !!JWT_SECRET)
console.log('[Medusa Config] COOKIE_SECRET present:', !!COOKIE_SECRET)

loadEnv(process.env.NODE_ENV, process.cwd());

console.log('[Medusa Config] Environment loaded')
console.log('[Medusa Config] About to build config object...')

// Log JWT configuration at startup
const resolvedJwtExpiresIn = JWT_EXPIRES_IN || '30d'
console.log('[Medusa Config] JWT_EXPIRES_IN value:', resolvedJwtExpiresIn)

const medusaConfig = {
  projectConfig: {
    databaseUrl: DATABASE_URL,
    databaseLogging: false,
    redisUrl: REDIS_URL,
    workerMode: WORKER_MODE,
    http: {
      adminCors: ADMIN_CORS,
      authCors: AUTH_CORS,
      storeCors: STORE_CORS,
      jwtSecret: JWT_SECRET,
      jwtExpiresIn: resolvedJwtExpiresIn,
      cookieSecret: COOKIE_SECRET
    },
    build: {
      rollupOptions: {
        external: [
          "@medusajs/dashboard",
          "@medusajs/ui",
          "react",
          "react-dom",
          "react/jsx-runtime",
          "react-router-dom",
          "@tanstack/react-query"
        ]
      }
    }
  },
  admin: {
    // The storefront origin, straight from env — `lib/constants` deliberately
    // stopped exporting a STOREFRONT_URL (see the comment there).
    storefrontUrl: process.env.STOREFRONT_PUBLIC_URL,
    backendUrl: BACKEND_URL,

    disable: SHOULD_DISABLE_ADMIN,

    /*
     * „Došlo k chybě" po nasazení (16. 11. 2026, vývojář: „nové objednávky se
     * hned nenačtou"). Každé nasazení přestaví administraci s novými názvy
     * souborů; karta, která zůstala otevřená, si při otevření objednávky
     * řekne o starý soubor, ten už neexistuje a stránka spadne. Obnovení
     * pomůže — tak ho uděláme sami: Vite při nepovedeném načtení části
     * stránky vyšle `vite:preloadError`, na to se stránka jednou obnoví
     * (pojistka proti smyčce: nejvýš jednou za 20 s).
     *
     * Vrací se JEN přídavek: Medusa výsledek slučuje se svým nastavením přes
     * `mergeConfig`, který pole pluginů spojí. Vrácený celý config zdvojil
     * všechny pluginy (i React) a vývojový admin padal na „inWebWorker has
     * already been declared" (17. 11. 2026).
     */
    vite: () => ({
      plugins: [
        {
          name: 'shop-reload-on-stale-chunk',
          /*
           * Záložka prohlížeče (19. 11. 2026, lib/admin-branding): ikona s logem
           * místo prázdného zástupce Medusy a titulek „Admin – Demo Shop".
           */
          transformIndexHtml(html) {
            const brandedHtml = String(html)
              .replace(/<link rel="icon"[^>]*data-placeholder-favicon[^>]*>/, `<link rel="icon" type="image/png" href="${ADMIN_FAVICON_HREF}" />`)
              .replace(/<title>[^<]*<\/title>/, `<title>${ADMIN_TITLE}</title>`);
            const tags = [
              {
                tag: 'script',
                injectTo: 'head',
                children: ADMIN_TITLE_JS,
              },
              {
                tag: 'script',
                injectTo: 'head',
                children: `window.addEventListener('vite:preloadError', function (event) {
  try {
    var last = Number(sessionStorage.getItem('shop-chunk-reload') || 0);
    if (Date.now() - last < 20000) return;
    sessionStorage.setItem('shop-chunk-reload', String(Date.now()));
  } catch (e) {}
  event.preventDefault();
  window.location.reload();
});`,
              },
              /*
               * Obnovení po nové verzi, napojené na Railway (18. 11. 2026,
               * přání majitele: „každý, kdo má admin otevřený, se musí obnovit
               * na novou verzi; rozepsané vstupy uložit a pak obnovit").
               *
               * 1) Strážce (lib/reload-keeper-script — stejný jako v obchodě):
               *    uloží rozepsaná pole, obnoví stránku a pole vrátí.
               * 2) Otisk sestavení: commit z Railway (RAILWAY_GIT_COMMIT_SHA)
               *    se při sestavení zapíše do index.html. Otevřený admin ho
               *    porovná s tím, co hlásí běžící backend (/shop-version) — po
               *    30 s a při návratu do záložky. Jiný commit = nové nasazení
               *    → obnovit (po ~2 s klidu, s uložením polí). Bez commitu
               *    (mimo Railway) se porovná název hlavního skriptu
               *    assets/index-<otisk>.js s aktuálním /app/.
               */
              {
                tag: 'script',
                injectTo: 'head',
                children: RELOAD_KEEPER_JS,
              },
              /* Šipky Zpět / Vpřed v horní liště (lib/admin-nav-script). */
              {
                tag: 'script',
                injectTo: 'body',
                children: ADMIN_NAV_JS,
              },
              {
                tag: 'script',
                injectTo: 'body',
                children: `window.__SHOP_ADMIN_COMMIT = ${JSON.stringify(
                  (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 12)
                )};
(function () {
  var built = window.__SHOP_ADMIN_COMMIT || '';
  var pattern = /assets\\/index-[\\w-]+\\.js/;
  var own = document.querySelector('script[type="module"][src*="assets/index-"]');
  var current = own ? (own.getAttribute('src').match(pattern) || [])[0] : null;
  if (!built && !current) return;
  var fired = false;
  function newVersion() {
    if (fired) return;
    fired = true;
    if (window.__shopReloadKeeper) window.__shopReloadKeeper.offer('Byla spuštěna nová verze administrace.');
    else window.location.reload();
  }
  function check() {
    if (fired) return;
    if (built) {
      fetch(window.location.origin + '/shop-version', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (b) { if (b && b.commit && b.commit !== built) newVersion(); })
        .catch(function () {});
      return;
    }
    fetch(window.location.origin + '/app/', { cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.text() : ''; })
      .then(function (html) {
        var next = (html.match(pattern) || [])[0];
        if (next && next !== current) newVersion();
      })
      .catch(function () {});
  }
  setInterval(check, 30000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
  window.addEventListener('focus', check);
})();`,
              },
            ]
            /* Bez <link rel=icon> v šabloně (jiná verze Medusy) přidat ikonu tagem. */
            if (!/rel="icon"/.test(brandedHtml)) {
              tags.push({ tag: 'link', injectTo: 'head', attrs: { rel: 'icon', type: 'image/png', href: ADMIN_FAVICON_HREF } });
            }
            return { html: brandedHtml, tags };
          },
        },
      ],
    }),
  },
  // Draft Orders is an official Medusa plugin, not a custom build. It was already a
  // dependency but was never registered, so its module, API routes and admin screens
  // were all inert. Registering it is what produces the `Objednávky > Draft Orders`
  // sidebar entry: the plugin's own admin extension declares `nested: "/orders"`, which
  // the dashboard appends to the core Orders item.
  plugins: [
    {
      resolve: '@medusajs/draft-order',
      options: {},
    },
  ],
  modules: [
    {
      key: Modules.FILE,
      resolve: '@medusajs/file',
      options: {
        // Jen JEDEN poskytovatel naráz: R2, když je nastavené, jinak MinIO,
        // jinak lokální disk. Klíče souborů jsou v R2 i MinIO stejné (kopie
        // 1:1), mění se jen začátek adresy uložené v databázi.
        providers: [
          // R2 jede přes NÁŠ modul, ne oficiální file-s3: ten nedělá slug
          // názvu ani neopravuje diakritiku z /admin/uploads (viz service.ts).
          ...(R2_ENDPOINT && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET && R2_PUBLIC_URL ? [{
            resolve: './src/modules/minio-file',
            id: 'r2',
            options: {
              endPoint: R2_ENDPOINT,
              accessKey: R2_ACCESS_KEY_ID,
              secretKey: R2_SECRET_ACCESS_KEY,
              bucket: R2_BUCKET,
              region: 'auto',
              publicUrl: R2_PUBLIC_URL,
              privateBucket: R2_PRIVATE_BUCKET,
              privateUrlBase: BACKEND_URL,
            }
          }] : MINIO_ENDPOINT && MINIO_ACCESS_KEY && MINIO_SECRET_KEY ? [{
            resolve: './src/modules/minio-file',
            id: 'minio',
            options: {
              endPoint: MINIO_ENDPOINT,
              accessKey: MINIO_ACCESS_KEY,
              secretKey: MINIO_SECRET_KEY,
              bucket: MINIO_BUCKET // Optional, default: medusa-media
            }
          }] : [{
            resolve: '@medusajs/file-local',
            id: 'local',
            options: {
              upload_dir: 'static',
              backend_url: `${BACKEND_URL}/static`
            }
          }])
        ]
      }
    },
    // Fulfillment providers
    {
      resolve: "@medusajs/medusa/fulfillment",
      options: {
        providers: [
          {
            // The registration id is what the admin *displays*: the dashboard
            // has no name field for a provider and derives the label from the
            // second segment of `<identifier>_<id>` (`formatProvider`). With
            // both segments equal it read "Ceska Posta Fulfillment"; `balikovna`
            // makes it read "Balikovna".
            //
            // This changes the composite provider_id, so the existing
            // "Česká pošta" shipping option has to be re-pointed at the provider
            // once — see docs/TODO-carrier-account.md.
            resolve: "./src/modules/ceskaPostaFulfillment",
            id: "balikovna",
            options: {
              api_url: BALIKOVNA_API_URL,
              api_token: BALIKOVNA_API_TOKEN,
              api_secret: BALIKOVNA_API_SECRET,
              customer_id: BALIKOVNA_API_CUSTOMER_ID,
              post_code: BALIKOVNA_API_POST_CODE,
              contract_number: BALIKOVNA_API_CONTRACT_NUMBER,
              location_number: BALIKOVNA_API_LOCATION_NUMBER,
            },
          },
          {
            // Osobní odběr as its own provider — nothing here involves a
            // carrier, so listing it under Balíkovna described a journey that
            // never happens. The registration id is what the admin displays.
            resolve: "./src/modules/pickupFulfillment",
            id: "osobni-odber",
            options: {},
          },
          {
            resolve: "./src/modules/zasilkovnaFulfillment",
            id: "packeta",
            options: {},
          },
        ],
      },
    },
    /*
     * Modul `sanity` tu stával a je pryč.
     *
     * Kopíroval produkty do Sanity, aby si je storefront četl odtamtud. Po
     * přechodu na ValeCMS není co kopírovat: produkty, ceny, sklad, objednávky,
     * kurzy i recenze drží Medusa a storefront je bere z ní; CMS drží redakční
     * texty a fotky a o produktech neví. Zmizel tím celý okruh — modul, link,
     * subscriber na `product.created`/`product.updated`, workflow, tři admin
     * routy a widget u produktu — a s ním i druhé místo, kde mohl obsah
     * produktu zastarat.
     *
     * Do administrace zbyl jediný odkaz do Studia; viz `src/admin/routes/obsah`.
     */
    {
      resolve: "./src/modules/wishlist",
    },
    {
      resolve: "@medusajs/medusa/analytics",
      options: {
        providers: [
          {
            resolve: "./src/modules/segment",
            id: "segment",
            options: {
              writeKey: SEGMENT_WRITE_KEY,
            },
          },
        ],
      },
    }, 
    {
      resolve: "./src/modules/product-review",
    },
    {
      resolve: "./src/modules/restock"
    },
    {
      resolve: "./src/modules/newsletter",
    },
    {
      resolve: "./src/modules/return-request",
    },
    {
      // Sledování zásilek ČP — viz docs/sledovani-zasilek.md.
      resolve: "./src/modules/parcel-tracking",
    },
    {
      resolve: "./src/modules/price-watch",
    },
    {
      // Historie cen pro § 12a ZOS (nejnižší cena za 30 dní před slevou).
      resolve: "./src/modules/price-history",
    },
    {
      // Odmítnuté e-maily z oprávněného zájmu (recenze, pokles ceny, košík) —
      // odkaz v patičce, § 7 odst. 3 zák. 480/2004 Sb. Viz lib/email-optout.ts.
      resolve: "./src/modules/email-optout",
    },
    {
      // Záznam o volbách v liště cookies — doložení souhlasu (právní brief E5).
      resolve: "./src/modules/consent-log",
    },
    {
      // Profilová fotka zákazníka v účtu. Viz lib/customer-photo.ts.
      resolve: "./src/modules/customer-photo",
    },
    {
      // Štítky — zásilka České pošty, která nešla přes obchod.
      resolve: "./src/modules/shipping-label",
    },
    {
      // Návod — GIFy k otazníkům v adminu a v obchodě (klíč → soubor).
      resolve: "./src/modules/navod",
    },
    {
      resolve: "./src/modules/bundled-product",
    },
    {
      resolve: "./src/modules/merchant-catalog",
    },
    {
      resolve: "./src/modules/merchant-order",
    },
    {
      resolve: "./src/modules/made-to-order",
    },
    {
      resolve: "./src/modules/dokumenty",
    },
    {
      // Course terms and reservations (kurzy) — see docs/kurzy-system.md.
      resolve: "./src/modules/course",
    },
    {
      // Dárkové poukazy (stránka Poukazy) — kód, zůstatek, uplatnění, platba ComGate.
      resolve: "./src/modules/gift-voucher",
    },
    {
      // Provozní deník — co se v obchodě stalo (platby, e-maily, změny
      // v administraci, přihlášení). Čte ho denní souhrn a stránka Provoz.
      resolve: "./src/modules/activity-log",
    },
    // iDoklad invoicing (FINISHINGTODOLIST §1) — registered only with
    // credentials in hand; without them every invoicing entry point degrades
    // to a logged no-op, so checkout and fulfilment never depend on it.
    ...(IDOKLAD_CLIENT_ID && IDOKLAD_CLIENT_SECRET ? [{
      resolve: "./src/modules/idoklad",
      options: {
        client_id: IDOKLAD_CLIENT_ID,
        client_secret: IDOKLAD_CLIENT_SECRET,
        application_id: IDOKLAD_APPLICATION_ID,
        vat_payer: IDOKLAD_VAT_PAYER,
        numeric_sequence_id: IDOKLAD_NUMERIC_SEQUENCE_ID,
        test_mode: IDOKLAD_TEST_MODE,
      },
    }] : []),
    ...(REDIS_URL ? [{
      key: Modules.EVENT_BUS,
      resolve: '@medusajs/medusa/event-bus-redis',
      options: {
        redisUrl: REDIS_URL
      }
    },
    // Cache na Redisu, ne v paměti procesu.
    //
    // Medusa bez tohohle zápisu registruje paměťovou cache. To stačí na
    // odlehčení dotazů, ale ne na počítadla, která něco brání: omezovač
    // žádostí o obnovu hesla (lib/reset-password-throttle.ts) by se nulou
    // při každém restartu a nasazení, a mezi instancemi by o sobě nevěděl —
    // tedy přesně ve chvíli, kdy je útok nejlevnější, by nefungoval.
    //
    // Podmínka je táž jako u sběrnice událostí o řádek výš: bez REDIS_URL
    // (lokální vývoj) zůstává paměťová a vývoj se nezmění.
    {
      key: Modules.CACHE,
      resolve: '@medusajs/medusa/cache-redis',
      options: {
        redisUrl: REDIS_URL
      }
    },
    {
      key: Modules.WORKFLOW_ENGINE,
      resolve: '@medusajs/medusa/workflow-engine-redis',
      options: {
        redis: {
          redisUrl: REDIS_URL,
        }
      }
    }] : []),
    // The notification module is registered unconditionally.
    //
    // It used to be registered only when an e-mail provider was configured, which
    // also took the admin's bell down with it: the bell reads the `feed` channel
    // from this same module. `@medusajs/notification-local` handles `feed` and
    // needs no configuration at all, so in-app notifications now work regardless
    // of whether e-mail is set up. E-mail providers stay conditional.
    {
      key: Modules.NOTIFICATION,
      resolve: '@medusajs/notification',
      options: {
        providers: [
          {
            resolve: '@medusajs/notification-local',
            id: 'local',
            options: {
              channels: ['feed'],
            },
          },
          ...(SENDGRID_API_KEY && SENDGRID_FROM_EMAIL ? [{
            resolve: '@medusajs/notification-sendgrid',
            id: 'sendgrid',
            options: {
              channels: ['email'],
              api_key: SENDGRID_API_KEY,
              from: SENDGRID_FROM_EMAIL,
            }
          }] : []),
          ...(RESEND_API_KEY && RESEND_FROM_EMAIL ? [{
            resolve: './src/modules/resend',
            id: 'resend',
            options: {
              channels: ['email'],
              api_key: RESEND_API_KEY,
              from: RESEND_FROM_EMAIL,
            },
          }] : []),
        ]
      }
    },
    // Payment providers (single registration with multiple providers)
    {
      key: Modules.PAYMENT,
      resolve: '@medusajs/payment',
      options: {
        providers: [
          // ComGate jen s přístupem — bez něj by modul plateb spadl a backend
          // by se nespustil vůbec (čerstvá kopie šablony, lokální vývoj).
          // Platit pak jde převodem, u pultu a dobírkou.
          ...(COMGATE_MERCHANT && COMGATE_SECRET ? [{
            resolve: './src/modules/comgate',
            id: 'comgate',
            options: {
              merchant: COMGATE_MERCHANT,
              secret: COMGATE_SECRET,
              test: COMGATE_TEST,
              country: COMGATE_COUNTRY,
              curr: COMGATE_CURRENCY,
              method: COMGATE_METHOD
            },
          }] : []),
          {
            // „Zaplatím při vyzvednutí" — cash taken in person at the
            // workshop. Not dobírka: no carrier is involved and D1 still
            // forbids that. It authorizes and never captures, so an order that
            // was promised but never collected can neither ship nor count as
            // revenue until she records the money (see the provider's docs).
            resolve: './src/modules/pickupPayment',
            id: 'pickup',
          },
          {
            // Dobírka — the carrier collects on delivery. Offered per product
            // and only inside Czechia; see the module's own note about this
            // reversing a previously standing rule.
            resolve: './src/modules/dobirkaPayment',
            id: 'ceska-posta',
            options: {},
          },
          // Stripe provider (conditionally enabled if env present)
          ...(STRIPE_API_KEY && STRIPE_WEBHOOK_SECRET ? [{
            resolve: '@medusajs/payment-stripe',
            id: 'stripe',
            options: {
              apiKey: STRIPE_API_KEY,
              webhookSecret: STRIPE_WEBHOOK_SECRET,
            },
          }] : []),
        ],
      },
    },
  ]
};

console.log('[Medusa Config] Config object created successfully')
console.log('[Medusa Config] About to export with defineConfig...')

export default defineConfig(medusaConfig);
