/**
 * Celý projekt na Railway v jednom souboru (Infrastructure as Code).
 *
 *   npm install                 # v kořeni — balík `railway`
 *   railway login && railway link
 *   railway config plan         # jen ukáže, co by se změnilo
 *   railway config apply        # po potvrzení založí / změní
 *
 * Nové projekty `railway.json` číst neumí, proto tenhle soubor. Hodnoty
 * proměnných tu nejsou: tajné se zadávají v Railway a `preserve()` je nechá být.
 *
 * Před prvním použitím změňte REPO a doplňte domény. Podrobnosti a pořadí
 * kroků: docs/RAILWAY.md.
 */
import { defineRailway, github, postgres, preserve, project, redis, service } from "railway/iac"

const REPO = "C3Studium/NAZEV-REPOZITARE"

/** Tajné hodnoty nastavené v Railway — soubor je jen nechává na místě. */
const keep = (...names: string[]) => Object.fromEntries(names.map((name) => [name, preserve()]))

export default defineRailway(() => {
  const db = postgres("Postgres")
  const cache = redis("Redis")

  const backend = service("Backend", {
    source: github(REPO, { branch: "main", rootDirectory: "backend" }),
    /* Push do storefrontu backend znovu nenasazuje (a naopak). */
    build: { watchPatterns: ["/backend/**"] },
    preDeploy: "npm run predeploy",
    healthcheck: "/health",
    healthcheckTimeout: 300,
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    env: {
      DATABASE_URL: db.env.DATABASE_URL,
      REDIS_URL: cache.env.REDIS_URL,
      NODE_ENV: "production",
      PORT: "8080",
      JWT_EXPIRES_IN: "30d",
      /* Jeden proces místo serveru + workeru: polovina paměti. */
      MEDUSA_WORKER_MODE: "shared",
      /* Linux vrací nepoužitou paměť dřív. */
      MALLOC_ARENA_MAX: "2",
      ...keep(
        "JWT_SECRET", "COOKIE_SECRET", "ADMIN_CORS", "STORE_CORS", "AUTH_CORS",
        "MEDUSA_ADMIN_EMAIL", "MEDUSA_ADMIN_PASSWORD",
        "BACKEND_PUBLIC_URL", "STOREFRONT_PUBLIC_URL", "REVALIDATE_SECRET",
        "ADMIN_BRIDGE_SECRET", "CMS_CRON_SECRET", "CMS_STUDIO_URL",
        "RESEND_API_KEY", "RESEND_FROM_EMAIL", "OWNER_NOTIFICATION_EMAIL", "DEV_NOTIFICATION_EMAIL",
        "R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "R2_PUBLIC_URL",
        "COMGATE_MERCHANT", "COMGATE_SECRET", "COMGATE_TEST",
        "BALIKOVNA_API_URL", "BALIKOVNA_API_TOKEN", "BALIKOVNA_API_SECRET",
        "BALIKOVNA_API_CUSTOMER_ID", "BALIKOVNA_API_POST_CODE",
        "BALIKOVNA_API_CONTRACT_NUMBER", "BALIKOVNA_API_LOCATION_NUMBER",
        "IDOKLAD_CLIENT_ID", "IDOKLAD_CLIENT_SECRET", "IDOKLAD_WEBHOOK_SECRET"
      ),
    },
  })

  const storefront = service("Storefront", {
    source: github(REPO, { branch: "main", rootDirectory: "storefront" }),
    build: { watchPatterns: ["/storefront/**"] },
    /* Jeden proces: bez npm a bez obalu (o ~100 MB méně). */
    start: "node scripts/run-next-with-storefront-env.js start --hostname 0.0.0.0",
    healthcheck: "/api/healthcheck",
    healthcheckTimeout: 300,
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    env: {
      /* Katalog po soukromé síti — provoz uvnitř projektu je zdarma. */
      MEDUSA_INTERNAL_URL: "http://backend.railway.internal:8080",
      MALLOC_ARENA_MAX: "2",
      NEXT_PUBLIC_DEFAULT_REGION: "cz",
      CMS_STORAGE_DRIVER: "supabase",
      CMS_MEDIA_BUCKET: "cms-media",
      ...keep(
        "GITHUB_PACKAGES_TOKEN", "NEXT_PUBLIC_MEDUSA_BACKEND_URL", "BACKEND_PUBLIC_URL",
        "NEXT_PUBLIC_BASE_URL", "REVALIDATE_SECRET", "ADMIN_BRIDGE_SECRET", "CMS_CRON_SECRET",
        "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY",
        "CMS_MEDIA_HOST", "CMS_SESSION_SECRET", "CMS_IP_HASH_SALT", "CMS_ADMIN_EMAIL",
        "CMS_ADMIN_PASSWORD", "CMS_MAIL_FROM", "RESEND_API_KEY", "NEXT_PUBLIC_CMS_BRAND"
      ),
    },
  })

  return project("e-shop", { resources: [db, cache, backend, storefront] })
})
