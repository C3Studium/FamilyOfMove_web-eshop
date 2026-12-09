// Celý test 1:1 — porty, databáze, cesty a proměnné prostředí obou backendů.
//
// Všechno ven jde na jeden mock (:9354) s předponou strany v cestě:
//   /a  Medusa (srovnání)      /b  Rust (srovnání)      /c  Rust sám (bez Medusy)
//   /s  seed (Medusa při zakládání dat)                 /f  storefront nad Rustem
// Medusa volá mock přes `jobs-check/guard.cjs` (každý cizí host → `/<strana>/ext/<host>/…`),
// Rust přes vlastní proměnné (`COMGATE_API_URL`, `EXTERNAL_MOCK_URL`…) na tytéž cesty.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

export const here = path.dirname(fileURLToPath(import.meta.url))
export const tools = path.resolve(here, "..")
export const rsRoot = path.resolve(tools, "..")
export const repo = path.resolve(rsRoot, "..")
export const backend = path.join(repo, "backend")
export const storefront = path.join(repo, "storefront")
export const outDir = path.join(rsRoot, "target", "full-test")
export const logDir = path.join(outDir, "logs")
fs.mkdirSync(logDir, { recursive: true })

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=") ?? d

// `--port-offset=N` posune všechny porty (Medusa, Rust, mock, storefront) o N a databázím dá
// příponu `_oN` — dva celé testy z různých worktree pak běží vedle sebe. Výchozí 0 = beze změny.
export const PORT_OFFSET = Number(arg("port-offset", 0))
export const PORTS = {
  medusa: Number(arg("medusa-port", 9351 + PORT_OFFSET)),
  rust: Number(arg("rust-port", 9352 + PORT_OFFSET)),
  alone: Number(arg("alone-port", 9353 + PORT_OFFSET)),
  mock: Number(arg("mock-port", 9354 + PORT_OFFSET)),
  storefront: Number(arg("storefront-port", 8150 + PORT_OFFSET)),
}
export const MOCK = `http://127.0.0.1:${PORTS.mock}`
export const mockSide = (side) => `${MOCK}/${side}`

const PG = process.env.FULLTEST_PG || "postgres://eshop:eshop-local@127.0.0.1:55432"
const dbSuffix = PORT_OFFSET ? `_o${PORT_OFFSET}` : ""
export const DB = {
  seed: `eshop_full_seed${dbSuffix}`,
  medusa: `eshop_full_medusa${dbSuffix}`,
  rust: `eshop_full_rust${dbSuffix}`,
  alone: `eshop_full_alone${dbSuffix}`,
  rsmig: `eshop_full_rsmig${dbSuffix}`,
}
export const dbUrl = (name) => `${PG}/${name}`
export const adminDbUrl = `${PG}/postgres`
// Pojistka: celý test smí mazat jen své databáze.
export const assertOwnDb = (name) => {
  if (!/^eshop_full_[a-z]+(_o\d+)?$/.test(name)) throw new Error(`full-test: databáze ${name} není moje — nesahám.`)
}

export const ADMIN = { email: "admin@localhost.test", password: "local-admin-123" }

// pg z backendu (junction node_modules na hlavní strom)
const modules = process.env.BACKEND_NODE_MODULES || path.join(backend, "node_modules")
if (!fs.existsSync(modules)) {
  throw new Error(`Chybí ${modules} — ve worktree: cmd /c mklink /J backend\\node_modules <hlavní strom>\\backend\\node_modules`)
}
export const backendModules = modules
const pgDir = fs.readdirSync(path.join(modules, ".pnpm")).filter((d) => /^pg@\d/.test(d)).sort().pop()
export const { Client } = createRequire(path.join(modules, ".pnpm", pgDir, "node_modules/pg/package.json"))("pg")

export const pg = async (url) => {
  const c = new Client({ connectionString: url })
  await c.connect()
  return c
}

// `--exe=` nebo `FULLTEST_EXE` = kopie přeloženého backendu (běžící test pak nebrání dalšímu `cargo build`)
export const exe = arg("exe", null) ? path.resolve(arg("exe")) : process.env.FULLTEST_EXE || path.join(rsRoot, "target", "release", process.platform === "win32" ? "backend-rs.exe" : "backend-rs")
export const medusaCli = path.join(modules, "@medusajs/cli/cli.js")
export const guard = path.join(tools, "jobs-check", "guard.cjs")

// Tajemství JWT/cookie z backend/.env — oba backendy musí podepisovat stejně (tokeny
// z jednoho platí na druhém; srovnávací sady na tom stojí).
const readEnv = (file) =>
  fs.existsSync(file)
    ? Object.fromEntries(
        fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^["'](.*)["']$/, "$1")]),
      )
    : {}
export const backendEnvFile = readEnv(path.join(backend, ".env"))

const CP_TEST = "b2b-test.postaonline.cz"

/** Společné pro oba backendy: služby jen na mock, nic skutečného. */
const common = (side) => ({
  STOREFRONT_INTERNAL_URL: mockSide(side),
  STOREFRONT_PUBLIC_URL: "https://obchod.test",
  BACKEND_PUBLIC_URL: "https://admin.obchod.test",
  SERVICE_PAIR_SECRET: "pair-check",
  REVALIDATE_SECRET: "pair-check",
  COMGATE_MERCHANT: "123456",
  COMGATE_SECRET: "tajne-check",
  COMGATE_TEST: "1",
  IDOKLAD_CLIENT_ID: "mock-client",
  IDOKLAD_CLIENT_SECRET: "mock-secret",
  IDOKLAD_TEST_MODE: "true",
  OWNER_NOTIFICATION_EMAIL: "majitelka@obchod.test",
  DEV_NOTIFICATION_EMAIL: "vyvojar@obchod.test",
  RESEND_DAILY_QUOTA: "0",
  RESEND_FROM_EMAIL: "",
  RESEND_API_KEY: "",
  RESEND_WEBHOOK_SECRET: "",
  SENDGRID_API_KEY: "",
  SEGMENT_WRITE_KEY: "",
  STRIPE_API_KEY: "",
  GOOGLE_TRANSLATE_API_KEY: "",
  GOOGLE_PLACE_ID: "",
  MAPY_API_KEY: "",
  PACKETA_API_KEY: "",
  // Studio/Supabase nikdy — prázdné = vypnuté
  SUPABASE_URL: "",
  NEXT_PUBLIC_SUPABASE_URL: "",
  SUPABASE_SERVICE_ROLE_KEY: "",
  CMS_STUDIO_URL: "",
  ADMIN_BRIDGE_SECRET: "bridge-check",
  STORE_API_PRIVATE: "",
  REDIS_URL: "",
  STORE_CORS: `http://localhost:${PORTS.storefront},http://127.0.0.1:${PORTS.storefront}`,
  ADMIN_CORS: `http://localhost:${PORTS.alone},http://127.0.0.1:${PORTS.mock},http://localhost:${PORTS.rust},http://localhost:${PORTS.medusa}`,
  AUTH_CORS: `http://localhost:${PORTS.storefront},http://localhost:${PORTS.alone},http://127.0.0.1:${PORTS.mock},http://localhost:${PORTS.rust},http://localhost:${PORTS.medusa}`,
  // ČP nAPI — testovací host (Medusa ho přes guard pošle na mock), údaje vymyšlené
  BALIKOVNA_API_TOKEN: "mock-cp-token",
  BALIKOVNA_API_SECRET: "mock-cp-secret",
  BALIKOVNA_API_CUSTOMER_ID: "M00001",
  BALIKOVNA_API_POST_CODE: "10000",
  BALIKOVNA_API_CONTRACT_NUMBER: "1234567890",
  BALIKOVNA_API_LOCATION_NUMBER: "1",
  TZ: "UTC",
})

/** Medusa (A, seed): `medusa develop` jen jako server (bez jobů), s pojistkou guard.cjs. */
export const medusaEnv = (side, db, port, { admin = false } = {}) => ({
  ...common(side),
  DATABASE_URL: dbUrl(db),
  PORT: String(port),
  MEDUSA_WORKER_MODE: "server",
  MEDUSA_DISABLE_ADMIN: admin ? "false" : "true",
  MEDUSA_DISABLE_TELEMETRY: "true",
  NODE_OPTIONS: `--require ${guard}`,
  JOBS_CHECK_MOCK: mockSide(side),
  BALIKOVNA_API_URL: `https://${CP_TEST}/restservices`,
  NODE_ENV: "development",
})

/** Rust (B, C): bez Medusy (`MEDUSA_URL` prázdné → neznámé routy 404), se zápisem. */
export const rustEnv = (side, db, port, extra = {}) => {
  const m = mockSide(side)
  return {
    ...common(side),
    DATABASE_URL: dbUrl(db),
    ENGINE_PORT: String(port),
    ENGINE_WRITE: "1",
    CHECKOUT_RUST: "1",
    MEDUSA_URL: "",
    JOBS: "",
    COMGATE_API_URL: `${m}/ext/payments.comgate.cz/v2.0`,
    IDOKLAD_API_URL: `${m}/ext/api.idoklad.cz/v3`,
    IDOKLAD_TOKEN_URL: `${m}/ext/identity.idoklad.cz/server/connect/token`,
    EXTERNAL_MOCK_URL: m,
    CNB_RATES_URL: `${m}/ext/www.cnb.cz/cs/financni-trhy/devizovy-trh/kurzy-devizoveho-trhu/kurzy-devizoveho-trhu/denni_kurz.txt`,
    CP_KALKULACKA_URL: `${m}/ext/www.postaonline.cz/kalkulacka-postovneho`,
    CP_TRACKING_API_URL: `${m}/ext/b2b.postaonline.cz/tracking`,
    PACKETA_API_URL: `${m}/ext/www.zasilkovna.cz/api/rest`,
    RESEND_API_URL: `${m}/ext/api.resend.com`,
    BALIKOVNA_API_URL: `${m}/ext/${CP_TEST}/restservices`,
    ENGINE_PROXY_LOG: path.join(outDir, `proxy-${side}.jsonl`),
    RUST_LOG: "backend_rs=info",
    ...extra,
  }
}
