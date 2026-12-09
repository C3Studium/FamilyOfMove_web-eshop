// Vlastní kopie místní databáze pro srovnání pokladny (`checkout-check.mjs`).
//
//   node backend-rs/tools/checkout-db.mjs            # eshop → eshop_checkout (znovu od nuly)
//   node backend-rs/tools/checkout-db.mjs --to=x_test
//
// Proč kopie: pokladna zapisuje (objednávky, platby, rezervace, notifikace) a srovnání
// pouští vlastní Medusu s mockem ComGate/iDokladu/e-mailů. Na sdílené `eshop` by
// druhá Medusa přepnula poskytovatele plateb (ComGate „zapnutý“) i ostatním agentům.
// Kopie: schéma z `migrations/0001_medusa_baseline.sql`, data tabulku po tabulce
// (`json_agg` → `json_populate_recordset`, bez kontrol cizích klíčů), sekvence stejně.
// Cílová databáze musí končit `_checkout` nebo `_test` — maže se celá.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const rsRoot = path.resolve(here, "..")
const backend = path.resolve(rsRoot, "../backend")
const modules = process.env.BACKEND_NODE_MODULES || path.join(backend, "node_modules")
const pgDir = fs.readdirSync(path.join(modules, ".pnpm")).filter((d) => /^pg@\d/.test(d)).sort().pop()
const require = createRequire(path.join(modules, ".pnpm", pgDir, "node_modules/pg/package.json"))
const { Client } = require("pg")

const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3)
const SOURCE = arg("from") || "postgres://eshop:eshop-local@127.0.0.1:55432/eshop"
const target = arg("to") || "eshop_checkout"
if (!/_(checkout|test)$/.test(target)) throw new Error(`Cíl ${target} nekončí na _checkout/_test — nepřepisuji.`)
const src = new URL(SOURCE)
if (!["127.0.0.1", "localhost"].includes(src.hostname)) throw new Error("Jen místní databáze.")
const TARGET = Object.assign(new URL(SOURCE), { pathname: `/${target}` }).toString()

const admin = new Client({ connectionString: SOURCE })
await admin.connect()
await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`, [target])
await admin.query(`drop database if exists "${target}"`)
await admin.query(`create database "${target}"`)

const to = new Client({ connectionString: TARGET })
await to.connect()
await to.query(fs.readFileSync(path.join(rsRoot, "migrations/0001_medusa_baseline.sql"), "utf8"))
await to.query("set session_replication_role = replica")

const tables = (
  await admin.query(`select c.relname t from pg_class c join pg_namespace n on n.oid = c.relnamespace
                      where n.nspname = 'public' and c.relkind in ('r','p') order by 1`)
).rows.map((r) => r.t)
const targetTables = new Set(
  (await to.query(`select c.relname t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')`)).rows.map((r) => r.t),
)
const cols = async (db, t) =>
  (
    await db.query(
      `select column_name c from information_schema.columns where table_schema = 'public' and table_name = $1
        and is_generated = 'NEVER' and coalesce(identity_generation, '') <> 'ALWAYS' order by ordinal_position`,
      [t],
    )
  ).rows.map((r) => r.c)

await to.query(`truncate ${tables.filter((t) => targetTables.has(t)).map((t) => `"${t}"`).join(", ")} cascade`)
let rows = 0
for (const t of tables) {
  if (!targetTables.has(t)) {
    console.log(`  (vynechávám ${t} — v baseline není)`)
    continue
  }
  const a = await cols(admin, t)
  const b = new Set(await cols(to, t))
  const common = a.filter((c) => b.has(c)).map((c) => `"${c}"`).join(", ")

  const n = Number((await admin.query(`select count(*) n from "${t}"`)).rows[0].n)
  for (let off = 0; off < n; off += 2000) {
    const { rows: [{ j }] } = await admin.query(`select coalesce(json_agg(x), '[]') j from (select ${common} from "${t}" limit 2000 offset ${off}) x`)
    await to.query(`insert into "${t}" (${common}) select ${common} from json_populate_recordset(null::"${t}", $1::json)`, [JSON.stringify(j)])
  }
  rows += n
}
const seqs = (await admin.query(`select sequencename s, last_value v from pg_sequences where schemaname = 'public'`)).rows
for (const s of seqs) {
  if (s.v != null) await to.query(`select setval('"${s.s}"', $1)`, [s.v]).catch(() => {})
}
console.log(`${target}: ${tables.length} tabulek, ${rows} řádků, ${seqs.length} sekvencí`)
await to.end()
await admin.end()
