// Snímek databáze a rozdíl „před → po“ pro srovnání zápisů adminu (`admin-write-check.mjs`).
//
// Každá tabulka se načte celá (řádek → JSON text podle primárního klíče). Kopie databáze
// je malá (desítky tisíc řádků), takže snímek trvá chvilku a rozdíl je úplný: nové řádky,
// smazané (i natvrdo) a změněné sloupce. Tabulky bez primárního klíče se porovnají jako
// multimnožina řádků.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const backend = path.resolve(here, "../../backend")
const modules = process.env.BACKEND_NODE_MODULES || path.join(backend, "node_modules")
const pgDir = fs.readdirSync(path.join(modules, ".pnpm")).filter((d) => /^pg@\d/.test(d)).sort().pop()
const require = createRequire(path.join(modules, ".pnpm", pgDir, "node_modules/pg/package.json"))
export const { Client } = require("pg")

/** Tabulky, které zapisuje jen jeden z backendů z vlastních důvodů (stav workflow Medusy). */
const SKIP = new Set(["workflow_execution", "mikro_orm_migrations", "link_module_migrations", "script_migrations"])

export async function connect(url) {
  const c = new Client({ connectionString: url })
  await c.connect()
  return c
}

let tableCache = null
async function tables(db) {
  if (tableCache) return tableCache
  const { rows } = await db.query(`
    select c.relname t,
           (select array_agg(a.attname::text order by array_position(i.indkey, a.attnum))
              from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
             where i.indrelid = c.oid and i.indisprimary) pk
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1`)
  tableCache = rows.filter((r) => !SKIP.has(r.t)).map((r) => ({ t: r.t, pk: r.pk ?? null }))
  return tableCache
}

/** Snímek: { tabulka: Map(klíč → json) } (bez klíče: Map(json → počet)). */
export async function snapshot(db) {
  const out = {}
  for (const { t, pk } of await tables(db)) {
    const { rows } = await db.query(`select row_to_json(x)::text j from "${t}" x`)
    const m = new Map()
    for (const { j } of rows) {
      if (pk) {
        const o = JSON.parse(j)
        m.set(pk.map((k) => o[k]).join("|"), j)
      } else m.set(j, (m.get(j) ?? 0) + 1)
    }
    out[t] = { pk, rows: m }
  }
  return out
}

/** Rozdíl dvou snímků: { tabulka: { added: [obj], removed: [obj], changed: [{key, before, after}] } }. */
export function diff(a, b) {
  const out = {}
  for (const t of Object.keys(b)) {
    const A = a[t]?.rows ?? new Map()
    const B = b[t].rows
    const d = { added: [], removed: [], changed: [] }
    if (b[t].pk) {
      for (const [k, j] of B) {
        const prev = A.get(k)
        if (prev === undefined) d.added.push(JSON.parse(j))
        else if (prev !== j) {
          const before = JSON.parse(prev)
          const after = JSON.parse(j)
          const cb = {}
          const ca = {}
          for (const c of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (JSON.stringify(before[c]) !== JSON.stringify(after[c])) {
              cb[c] = before[c]
              ca[c] = after[c]
            }
          }
          d.changed.push({ row: after, before: cb, after: ca })
        }
      }
      for (const [k, j] of A) if (!B.has(k)) d.removed.push(JSON.parse(j))
    } else {
      for (const [j, n] of B) for (let i = (A.get(j) ?? 0); i < n; i++) d.added.push(JSON.parse(j))
      for (const [j, n] of A) for (let i = (B.get(j) ?? 0); i < n; i++) d.removed.push(JSON.parse(j))
    }
    if (d.added.length || d.removed.length || d.changed.length) out[t] = d
  }
  return out
}
