#!/usr/bin/env node
// Lokální databáze (Postgres) a lokální R2 bez Dockeru a bez účtů.
//
//   node local/stack.mjs start           spustí obojí v popředí (Ctrl+C = zastavit)
//   node local/stack.mjs stop            zastaví běžící instanci z jiného okna
//   node local/stack.mjs status          běží? co je v databázích a bucketech
//   node local/stack.mjs env             vypíše řádky do medusa-backend/.env a storefront/.env.local
//   node local/stack.mjs env --write     zapíše je (cizí hodnoty nepřepíše, --force ano)
//   node local/stack.mjs studio-db       tabulky Studia do databáze `studio` (opakovatelné)
//   node local/stack.mjs reset --yes     smaže všechna lokální data (jen když neběží)
//
// Návod: docs/LOKALNE.md
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"

import {
  BACKEND_DIR, DATA_DIR, HOST, PG, PG_DATA_DIR, PG_LOG_FILE, PORTS, R2, R2_DATA_DIR,
  R2_URL, STATE_FILE, STOREFRONT_DIR, pgUrl,
} from "./config.mjs"
import { createR2Server } from "./r2.mjs"

const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
const command = args.find((a) => !a.startsWith("--")) || "start"
const flag = (name) => args.includes(`--${name}`)

const line = (text = "") => process.stdout.write(`${text}\n`)
const fail = (text) => {
  process.stderr.write(`\n✗ ${text}\n\n`)
  process.exit(1)
}

const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"))
  } catch {
    return null
  }
}

async function health() {
  try {
    const res = await fetch(`${R2_URL}/__local/health`, { signal: AbortSignal.timeout(1500) })
    return res.ok ? await res.json() : null
  } catch {
    return null
  }
}

function loadDeps() {
  try {
    return { EmbeddedPostgres: require("embedded-postgres").default ?? require("embedded-postgres"), pg: require("pg") }
  } catch {
    fail("Chybí balíčky — spusťte jednou `npm install` ve složce local/ (stáhne Postgres pro tenhle systém).")
  }
}

// ── start ───────────────────────────────────────────────────────────────────

async function start() {
  if (await health()) fail(`Už běží (${R2_URL}). Zastavit: node local/stack.mjs stop`)
  const { EmbeddedPostgres, pg } = loadDeps()
  fs.mkdirSync(DATA_DIR, { recursive: true })

  const pgLog = fs.createWriteStream(PG_LOG_FILE, { flags: "a" })
  const epg = new EmbeddedPostgres({
    databaseDir: PG_DATA_DIR,
    user: PG.user,
    password: PG.password,
    port: PORTS.postgres,
    persistent: true,
    // UTF8 + C: na Windows by initdb jinak vzal kódování systému (WIN1250)
    // a čeština v datech by se rozbila.
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-c", `listen_addresses=${HOST}`],
    onLog: (message) => pgLog.write(`${message}\n`),
    onError: (message) => pgLog.write(`[chyba] ${message}\n`),
  })

  const fresh = !fs.existsSync(path.join(PG_DATA_DIR, "PG_VERSION"))
  if (fresh) {
    line("Zakládám databázový cluster (jen poprvé) …")
    await epg.initialise()
  }
  try {
    await epg.start()
  } catch (error) {
    fail(`Postgres se nespustil (port ${PORTS.postgres} obsazený?). Podrobnosti: ${PG_LOG_FILE}\n  ${error?.message || error}`)
  }

  const created = []
  const admin = new pg.Client({ host: HOST, port: PORTS.postgres, user: PG.user, password: PG.password, database: "postgres" })
  await admin.connect()
  for (const name of [PG.shopDb, PG.studioDb]) {
    const { rowCount } = await admin.query("select 1 from pg_database where datname = $1", [name])
    if (!rowCount) {
      await admin.query(`create database "${name}" encoding 'UTF8' template template0`)
      created.push(name)
    }
  }
  await admin.end()

  const token = randomBytes(16).toString("hex")
  let stopping = null
  const shutdown = (why) => {
    if (stopping) return stopping
    line(`\nZastavuji (${why}) …`)
    stopping = (async () => {
      await new Promise((resolve) => server.close(resolve))
      await epg.stop().catch(() => {})
      fs.rmSync(STATE_FILE, { force: true })
      line("Zastaveno. Data zůstala v local/.data.")
      process.exit(0)
    })()
    return stopping
  }

  const server = createR2Server({
    dataDir: R2_DATA_DIR,
    credentials: { accessKeyId: R2.accessKeyId, secretAccessKey: R2.secretAccessKey },
    buckets: [R2.shopBucket, R2.studioBucket, R2.privateBucket],
    privateBuckets: [R2.privateBucket],
    log: (message) => line(`  r2  ${message}`),
    control(req, res, rawPath) {
      if (rawPath === "/__local/health") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true, pid: process.pid, ports: PORTS }))
        return true
      }
      if (rawPath === "/__local/stop") {
        const ok = req.method === "POST" && req.headers["x-local-token"] === token
        res.writeHead(ok ? 202 : 403)
        res.end()
        if (ok) shutdown("příkaz stop")
        return true
      }
      return false
    },
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(PORTS.r2, HOST, resolve)
  }).catch(async (error) => {
    await epg.stop().catch(() => {})
    fail(`Lokální R2 nemůže na port ${PORTS.r2} (${error.code || error.message}). Jiný port: LOCAL_R2_PORT=9901`)
  })

  fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, token, ports: PORTS, startedAt: new Date().toISOString() }, null, 2))
  process.on("SIGINT", () => shutdown("Ctrl+C"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))

  line("")
  line("Lokální databáze a R2 běží  (Ctrl+C = zastavit)")
  line("")
  line(`  Postgres   ${HOST}:${PORTS.postgres}   databáze ${PG.shopDb} (Medusa), ${PG.studioDb} (Studio)${created.length ? `  — nově: ${created.join(", ")}` : ""}`)
  line(`  R2 (S3)    ${R2_URL}   buckety ${R2.shopBucket}, ${R2.studioBucket}, ${R2.privateBucket} (soukromý)`)
  line(`  Data       local/.data   (log Postgresu: local/.data/postgres.log)`)
  if (created.includes(PG.shopDb) || created.includes(PG.studioDb)) {
    line("")
    line("Prázdné databáze — další kroky jsou v docs/LOKALNE.md (env --write, migrace, seed).")
  }
  line("")
}

// ── stop / status ──────────────────────────────────────────────────────────

async function stop() {
  const state = readState()
  if (!state || !(await health())) {
    fs.rmSync(STATE_FILE, { force: true })
    line("Neběží.")
    return
  }
  const res = await fetch(`${R2_URL}/__local/stop`, { method: "POST", headers: { "x-local-token": state.token } }).catch(() => null)
  if (!res || res.status !== 202) fail("Běžící instance stop odmítla — zastavte ji v jejím okně (Ctrl+C).")
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250))
    if (!(await health())) {
      line("Zastaveno.")
      return
    }
  }
  fail("Pořád běží — zastavte ji v jejím okně (Ctrl+C).")
}

function bucketStats(bucket) {
  const dir = path.join(R2_DATA_DIR, bucket, "o")
  let count = 0
  let bytes = 0
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    count += 1
    bytes += fs.statSync(path.join(dir, name)).size
  }
  return `${count} souborů, ${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function status() {
  const running = await health()
  line("")
  line(running ? `Běží (proces ${running.pid}).` : "Neběží — spustit: node local/stack.mjs start")
  if (running) {
    const { pg } = loadDeps()
    for (const name of [PG.shopDb, PG.studioDb]) {
      const client = new pg.Client({ connectionString: pgUrl(name) })
      try {
        await client.connect()
        const { rows } = await client.query(
          "select count(*)::int as tables, pg_size_pretty(pg_database_size(current_database())) as size from information_schema.tables where table_schema = 'public'"
        )
        line(`  ${name.padEnd(7)} ${rows[0].tables} tabulek, ${rows[0].size}`)
      } catch (error) {
        line(`  ${name.padEnd(7)} nedostupná: ${error.message}`)
      } finally {
        await client.end().catch(() => {})
      }
    }
  }
  for (const bucket of [R2.shopBucket, R2.studioBucket, R2.privateBucket]) line(`  ${bucket.padEnd(11)} ${bucketStats(bucket)}`)
  line("")
}

// ── env ────────────────────────────────────────────────────────────────────

const random = () => randomBytes(32).toString("hex")

/** Hodnoty ze šablony, které se smí přepsat, jako by bylo prázdno. */
const TEMPLATE_DEFAULTS = { CMS_STORAGE_DRIVER: "supabase" }

function parseEnv(file) {
  if (!fs.existsSync(file)) return new Map()
  const values = new Map()
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = raw.match(/^\s*([A-Z0-9_]+)\s*=(.*)$/)
    if (match) values.set(match[1], match[2].trim().replace(/^(['"])(.*)\1$/, "$2"))
  }
  return values
}

/**
 * Plán zápisu. `local` = míří na lokální databázi/R2: zapíše se do prázdného
 * nebo přepíše se `--force`. `empty` = rozumný výchozí stav pro vývoj
 * (tajemství, adresy): jen do prázdného, nikdy se nepřepisuje.
 */
function envPlan() {
  const backend = parseEnv(path.join(BACKEND_DIR, ".env"))
  const storefront = parseEnv(path.join(STOREFRONT_DIR, ".env.local"))
  // Stejná hodnota do obou souborů — jinak by si backend a storefront nerozuměly.
  const sharedValues = new Map()
  const shared = (name) => {
    if (!sharedValues.has(name)) sharedValues.set(name, backend.get(name) || storefront.get(name) || random())
    return sharedValues.get(name)
  }

  return {
    backend: {
      file: path.join(BACKEND_DIR, ".env"),
      template: path.join(BACKEND_DIR, ".env.template"),
      current: backend,
      local: {
        DATABASE_URL: pgUrl(PG.shopDb),
        R2_ENDPOINT: R2_URL,
        R2_ACCESS_KEY_ID: R2.accessKeyId,
        R2_SECRET_ACCESS_KEY: R2.secretAccessKey,
        R2_BUCKET: R2.shopBucket,
        R2_PUBLIC_URL: `${R2_URL}/${R2.shopBucket}`,
        R2_PRIVATE_BUCKET: R2.privateBucket,
      },
      empty: {
        JWT_SECRET: random(),
        COOKIE_SECRET: random(),
        STORE_CORS: "http://localhost:8000",
        ADMIN_CORS: "http://localhost:9000",
        AUTH_CORS: "http://localhost:8000,http://localhost:9000",
        BACKEND_PUBLIC_URL: "http://localhost:9000",
        STOREFRONT_PUBLIC_URL: "http://localhost:8000",
        REVALIDATE_SECRET: shared("REVALIDATE_SECRET"),
        ADMIN_BRIDGE_SECRET: shared("ADMIN_BRIDGE_SECRET"),
        SERVICE_PAIR_SECRET: shared("SERVICE_PAIR_SECRET"),
        CMS_CRON_SECRET: shared("CMS_CRON_SECRET"),
      },
    },
    storefront: {
      file: path.join(STOREFRONT_DIR, ".env.local"),
      template: path.join(STOREFRONT_DIR, ".env.template"),
      current: storefront,
      local: {
        NEXT_PUBLIC_MEDIA_HOST: R2_URL,
        DATABASE_URL: pgUrl(PG.studioDb),
        CMS_STORAGE_DRIVER: "s3",
        CMS_S3_ENDPOINT: R2_URL,
        CMS_S3_BUCKET: R2.studioBucket,
        CMS_S3_ACCESS_KEY_ID: R2.accessKeyId,
        CMS_S3_SECRET_ACCESS_KEY: R2.secretAccessKey,
        CMS_S3_REGION: "auto",
        CMS_MEDIA_HOST: R2_URL,
      },
      empty: {
        NEXT_PUBLIC_MEDUSA_BACKEND_URL: "http://localhost:9000",
        NEXT_PUBLIC_BASE_URL: "http://localhost:8000",
        CMS_SESSION_SECRET: random(),
        CMS_IP_HASH_SALT: random(),
        CMS_ADMIN_EMAIL: "studio@localhost.test",
        CMS_ADMIN_PASSWORD: randomBytes(9).toString("base64url"),
        REVALIDATE_SECRET: shared("REVALIDATE_SECRET"),
        ADMIN_BRIDGE_SECRET: shared("ADMIN_BRIDGE_SECRET"),
        SERVICE_PAIR_SECRET: shared("SERVICE_PAIR_SECRET"),
        CMS_CRON_SECRET: shared("CMS_CRON_SECRET"),
      },
    },
  }
}

function applyEnv(target, { force }) {
  const { file, template, current, local, empty } = target
  if (!fs.existsSync(file)) {
    if (fs.existsSync(template)) fs.copyFileSync(template, file)
    else fs.writeFileSync(file, "")
  }
  const isEmpty = (name) => !current.get(name) || TEMPLATE_DEFAULTS[name] === current.get(name)

  const writes = {}
  const kept = []
  for (const [name, value] of Object.entries(local)) {
    if (current.get(name) === value) continue
    if (isEmpty(name) || force) writes[name] = value
    else kept.push(name)
  }
  for (const [name, value] of Object.entries(empty)) if (isEmpty(name)) writes[name] = value

  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/)
  const done = new Set()
  const next = lines.map((raw) => {
    const match = raw.match(/^\s*([A-Z0-9_]+)\s*=/)
    if (!match || !(match[1] in writes) || done.has(match[1])) return raw
    done.add(match[1])
    return `${match[1]}=${writes[match[1]]}`
  })
  const missing = Object.keys(writes).filter((name) => !done.has(name))
  if (missing.length) {
    if (next.at(-1) === "") next.pop()
    next.push("", "# ── Lokální databáze a R2 (node local/stack.mjs env --write) ──")
    for (const name of missing) next.push(`${name}=${writes[name]}`)
    next.push("")
  }
  fs.writeFileSync(file, next.join("\n"))
  return { written: Object.keys(writes), kept }
}

function env() {
  const plan = envPlan()
  if (!flag("write")) {
    line("")
    line("# backend/.env")
    for (const [k, v] of Object.entries(plan.backend.local)) line(`${k}=${v}`)
    line("")
    line("# storefront/.env.local")
    for (const [k, v] of Object.entries(plan.storefront.local)) line(`${k}=${v}`)
    line("")
    line("Zapsat rovnou: node local/stack.mjs env --write")
    line("(doplní i prázdná tajemství a adresy localhost; vyplněné hodnoty nechá být)")
    line("")
    return
  }
  const force = flag("force")
  line("")
  for (const [label, target] of [["backend/.env", plan.backend], ["storefront/.env.local", plan.storefront]]) {
    const { written, kept } = applyEnv(target, { force })
    line(`${label}: zapsáno ${written.length}${written.length ? ` (${written.join(", ")})` : ""}`)
    if (kept.length) line(`  ponecháno, má jinou hodnotu: ${kept.join(", ")}  — přepsat: --force`)
    if (written.includes("CMS_ADMIN_PASSWORD")) {
      line(`  přihlášení do Studia: ${target.empty.CMS_ADMIN_EMAIL} / ${target.empty.CMS_ADMIN_PASSWORD}`)
    }
  }
  line("")
}

// ── studio-db ──────────────────────────────────────────────────────────────

/**
 * Tabulky Studia do lokální databáze `studio`. Šablona nese slepenec
 * `migrations-postgres.sql` (pro holý Postgres, bez RLS ze Supabase);
 * `valecms migrate` chce číslované soubory, proto ho pouštíme sami.
 * Psaný jako opakovatelný — spustit znovu po aktualizaci ValeCMS je v pořádku.
 */
async function studioDb() {
  if (!(await health())) fail("Neběží — nejdřív: node local/stack.mjs start")
  const file = path.join(STOREFRONT_DIR, "migrations", "migrations-postgres.sql")
  if (!fs.existsSync(file)) fail(`Chybí ${path.relative(process.cwd(), file)}`)
  const { pg } = loadDeps()
  const client = new pg.Client({ connectionString: pgUrl(PG.studioDb) })
  await client.connect()
  try {
    await client.query("begin")
    await client.query(fs.readFileSync(file, "utf8"))
    await client.query("commit")
    const { rows } = await client.query(
      "select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name like 'cms\\_%'"
    )
    line(`Studio: ${rows[0].n} tabulek cms_* v databázi ${PG.studioDb}.`)
  } catch (error) {
    await client.query("rollback").catch(() => {})
    fail(`SQL Studia selhalo, nic se nezapsalo: ${error.message}`)
  } finally {
    await client.end().catch(() => {})
  }
}

// ── reset ──────────────────────────────────────────────────────────────────

async function reset() {
  if (await health()) fail("Nejdřív zastavit: node local/stack.mjs stop")
  if (!flag("yes")) fail("Smaže lokální databáze i soubory v local/.data. Potvrdit: node local/stack.mjs reset --yes")
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  line("Smazáno. Další `start` založí prázdné databáze a buckety.")
}

const commands = { start, stop, status, env, "studio-db": studioDb, reset }
if (!commands[command]) fail(`Neznámý příkaz „${command}“. Umím: ${Object.keys(commands).join(", ")}`)
await commands[command]()
