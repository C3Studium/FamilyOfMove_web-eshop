// Snímek schématu, které vytvořily migrace Medusy, pro Rust backend.
//
//   node backend-rs/tools/schema-snapshot.mjs            # čte DATABASE_URL z backend-rs/.env nebo backend/.env
//
// Zapíše:
//   backend-rs/migrations/0001_medusa_baseline.sql  — celé schéma (tabulky, sloupce, klíče, indexy)
//   backend-rs/schema/medusa-schema.json            — tabulka → sloupce (+ seznam migrací Medusy)
//
//   node backend-rs/tools/schema-snapshot.mjs --reference
//
// Zapíše jen backend-rs/migrations/0002_reference_data.sql — číselníky, které
// Medusa zakládá až při startu (měny, země, poskytovatelé plateb, dopravy,
// notifikací a daní). Bez nich prázdná databáze Rustu nemá komu poslat e-mail
// ani v jaké měně počítat. Země bez regionu (region_id = NULL) — regiony jsou
// data obchodu, ne číselník.
//
// Worktree dílu nemá node_modules: BACKEND_NODE_MODULES=<hlavní strom>/backend/node_modules.
//
// Rust na sdílené databázi schéma nikdy nemění: `backend-rs check` porovná živou
// databázi s tímto snímkem. Baseline se pouští jen na prázdnou databázi.
// Jen čte: spojení běží v režimu read-only.

import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "..")
const repo = path.resolve(root, "..")

const readEnv = (file) =>
  fs.existsSync(file)
    ? Object.fromEntries(
        fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l))
          .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"(.*)"$/, "$1")]),
      )
    : {}
const env = { ...readEnv(path.join(repo, "backend/.env")), ...readEnv(path.join(root, ".env")), ...process.env }
if (!env.DATABASE_URL) throw new Error("Chybí DATABASE_URL")

const modules = env.BACKEND_NODE_MODULES || path.join(repo, "backend/node_modules")
const pgDir = fs.readdirSync(path.join(modules, ".pnpm")).filter((d) => /^pg@\d/.test(d)).sort().pop()
const require = createRequire(path.join(modules, ".pnpm", pgDir, "node_modules/pg/package.json"))
const { Client } = require("pg")

const db = new Client({ connectionString: env.DATABASE_URL })
await db.connect()
await db.query("SET default_transaction_read_only = on")
const rows = async (sql, args = []) => (await db.query(sql, args)).rows

if (process.argv.includes("--reference")) {
  const lit = (v) => {
    if (v == null) return "NULL"
    if (v instanceof Date) return `'${v.toISOString()}'`
    if (Array.isArray(v)) return `'{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(",")}}'`
    if (typeof v === "object") return `'${JSON.stringify(v).replace(/'/g, "''")}'`
    if (typeof v === "number" || typeof v === "boolean") return String(v)
    return `'${String(v).replace(/'/g, "''")}'`
  }
  const tabulky = [
    ["currency", "code"],
    ["region_country", "iso_2"],
    ["notification_provider", "id"],
    ["payment_provider", "id"],
    ["fulfillment_provider", "id"],
    ["tax_provider", "id"],
  ]
  const out = [
    `-- Číselníky, které Medusa zakládá při startu (snímek ${new Date().toISOString().slice(0, 10)}).`,
    "-- Vygenerováno: node backend-rs/tools/schema-snapshot.mjs --reference — ručně neupravovat.",
    "-- Země jsou bez regionu; ON CONFLICT DO NOTHING = bezpečné i nad databází, kde už jsou.",
    "",
  ]
  for (const [t, key] of tabulky) {
    const data = await rows(`select * from "${t}" where deleted_at is null order by "${key}"`)
    if (!data.length) continue
    const cols = Object.keys(data[0])
    out.push(`-- ${t}: ${data.length}`)
    for (const r of data) {
      if (t === "region_country") r.region_id = null
      out.push(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((c) => lit(r[c])).join(", ")}) ON CONFLICT DO NOTHING;`)
    }
    out.push("")
  }
  await db.end()
  fs.writeFileSync(path.join(root, "migrations/0002_reference_data.sql"), out.join("\n"))
  console.log(`0002_reference_data.sql: ${out.filter((l) => l.startsWith("INSERT")).length} řádků`)
  process.exit(0)
}

const tables = (await rows(
  `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind in ('r','p') order by 1`,
)).map((r) => r.name)

const columns = await rows(
  `select table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default,
          character_maximum_length, numeric_precision, numeric_scale
     from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position`,
)
const typeOf = (c) => {
  const t = (
    {
      "character varying": c.character_maximum_length ? `varchar(${c.character_maximum_length})` : "varchar",
      "timestamp with time zone": "timestamptz",
      "timestamp without time zone": "timestamp",
      ARRAY: `${c.udt_name.replace(/^_/, "")}[]`,
      "USER-DEFINED": `"${c.udt_name}"`,
      numeric: c.numeric_precision ? `numeric(${c.numeric_precision},${c.numeric_scale})` : "numeric",
    }[c.data_type] ?? c.data_type
  )
  return t
}
const constraints = await rows(
  `select rel.relname as table_name, con.conname as name, con.contype as type, pg_get_constraintdef(con.oid) as def
     from pg_constraint con join pg_class rel on rel.oid = con.conrelid join pg_namespace n on n.oid = rel.relnamespace
    where n.nspname = 'public' and con.contype in ('p','u','f','c') order by rel.relname, con.contype desc, con.conname`,
)
const indexes = await rows(
  `select i.tablename as table_name, i.indexname as name, i.indexdef as def from pg_indexes i
    where i.schemaname = 'public'
      and not exists (select 1 from pg_constraint c where c.conname = i.indexname)
    order by i.tablename, i.indexname`,
)
const enums = await rows(
  `select t.typname as name, array_agg(e.enumlabel::text order by e.enumsortorder)::text[] as labels
     from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public' group by t.typname order by 1`,
)
const sequences = (await rows(
  `select sequence_name from information_schema.sequences where sequence_schema = 'public' order by 1`,
)).map((r) => r.sequence_name)
const migrations = tables.includes("mikro_orm_migrations")
  ? (await rows(`select name from mikro_orm_migrations order by id`)).map((r) => r.name)
  : []
const ledgers = {}
for (const t of ["mikro_orm_migrations", "link_module_migrations", "script_migrations"]) {
  if (!tables.includes(t)) continue
  const cols = columns.filter((c) => c.table_name === t && c.column_name !== "id").map((c) => c.column_name)
  ledgers[t] = { cols, rows: await rows(`select ${cols.map((c) => `"${c}"`).join(", ")} from "${t}" order by id`) }
}
const version = (await rows("show server_version"))[0].server_version
await db.end()

// --- SQL baseline ------------------------------------------------------------
const q = (s) => `"${s}"`
const out = []
out.push(`-- Medusa 2.18 schéma, snímek ${new Date().toISOString().slice(0, 10)} (Postgres ${version}).`)
out.push(`-- Vygenerováno: node backend-rs/tools/schema-snapshot.mjs — ručně neupravovat.`)
out.push(`-- Pouští se JEN na prázdnou databázi (backend-rs migrate). Sdílenou databázi spravuje Medusa.`)
out.push("")
for (const e of enums) out.push(`CREATE TYPE ${q(e.name)} AS ENUM (${e.labels.map((l) => `'${l.replace(/'/g, "''")}'`).join(", ")});`)
if (enums.length) out.push("")
for (const s of sequences) out.push(`CREATE SEQUENCE IF NOT EXISTS ${q(s)};`)
if (sequences.length) out.push("")
for (const t of tables) {
  const cols = columns.filter((c) => c.table_name === t)
  const body = cols.map((c) => {
    let line = `  ${q(c.column_name)} ${typeOf(c)}`
    if (c.column_default != null) line += ` DEFAULT ${c.column_default}`
    if (c.is_nullable === "NO") line += " NOT NULL"
    return line
  })
  for (const k of constraints.filter((k) => k.table_name === t && k.type !== "f")) body.push(`  CONSTRAINT ${q(k.name)} ${k.def}`)
  out.push(`CREATE TABLE ${q(t)} (\n${body.join(",\n")}\n);`)
}
out.push("")
for (const s of sequences) {
  const owner = columns.find((c) => String(c.column_default ?? "").includes(`'${s}'`))
  if (owner) out.push(`ALTER SEQUENCE ${q(s)} OWNED BY ${q(owner.table_name)}.${q(owner.column_name)};`)
}
out.push("")
for (const k of constraints.filter((k) => k.type === "f")) out.push(`ALTER TABLE ${q(k.table_name)} ADD CONSTRAINT ${q(k.name)} ${k.def};`)
out.push("")
for (const i of indexes) out.push(`${i.def};`)
out.push("")
out.push("-- Záznamy migrací Medusy, které tohle schéma obsahuje (aby je Medusa nepouštěla znovu).")
const lit = (v) => (v == null ? "NULL" : v instanceof Date ? `'${v.toISOString()}'` : typeof v === "object" ? `'${JSON.stringify(v).replace(/'/g, "''")}'` : `'${String(v).replace(/'/g, "''")}'`)
for (const [t, { cols, rows: rs }] of Object.entries(ledgers))
  for (const r of rs) out.push(`INSERT INTO ${q(t)} (${cols.map(q).join(", ")}) VALUES (${cols.map((c) => lit(r[c])).join(", ")});`)
for (const t of Object.keys(ledgers)) out.push(`SELECT setval('${t}_id_seq', (SELECT coalesce(max(id), 1) FROM ${q(t)}));`)
out.push("")

fs.mkdirSync(path.join(root, "migrations"), { recursive: true })
fs.mkdirSync(path.join(root, "schema"), { recursive: true })
fs.writeFileSync(path.join(root, "migrations/0001_medusa_baseline.sql"), out.join("\n"))

const schema = {
  medusa: "2.18.0",
  postgres: version,
  tables: Object.fromEntries(
    tables.map((t) => [t, columns.filter((c) => c.table_name === t).map((c) => ({ name: c.column_name, type: typeOf(c), nullable: c.is_nullable === "YES" }))]),
  ),
  enums: Object.fromEntries(enums.map((e) => [e.name, e.labels])),
  migrations,
}
fs.writeFileSync(path.join(root, "schema/medusa-schema.json"), JSON.stringify(schema, null, 1))
console.log(`tabulek ${tables.length}, sloupců ${columns.length}, omezení ${constraints.length}, indexů ${indexes.length}, enumů ${enums.length}, migrací ${migrations.length}`)
