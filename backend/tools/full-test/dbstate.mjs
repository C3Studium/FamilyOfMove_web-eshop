// Kontrolní body: celý stav obou databází (snímek `admin-write-db.mjs`), každá tabulka
// jako multimnožina řádků bez nových id a časů (`blindRow`). Hlásí počty řádků a řádky,
// které má jen jedna strana.
import { snapshot } from "../admin-write-db.mjs"
import { blindRow } from "./normalize.mjs"

// Tabulky, které píše jen jeden backend z povahy věci (ne chyba):
//   workflow_execution — stav workflow Medusy (SKIP v admin-write-db), rs_migrations — kniha Rustu.
const LINK_TABLES = new Set(["order_cart", "order_payment_collection", "order_promotion", "cart_payment_collection", "order_fulfillment"])
// Sloupce s hodnotou, která se liší i při shodném chování.
const VOLATILE_COLS = {
  activity_event: ["duration_ms"],
  // Akce změny vznikají v pořadí řádků objednávky — Medusa i Rust je zakládají seřazené podle
  // id položky, a ta mají položky jedné objednávky náhodná (táž milisekunda ULID), u každé
  // strany jinak. Pořadí (`ordering`) proto určuje náhoda id, ne chování; akce se srovnávají
  // bez něj (jako `ignoreKeys: ["ordering"]` v admin-write-check).
  order_change_action: ["ordering"],
  notification: ["external_id"],
  auth_identity: [],
  provider_identity: ["provider_metadata"], // hash hesla se solí
}

/** Tabulka ze snímku ({pk, rows}) → Map(řádek bez id a časů → počet). */
const blindTable = (t, snap, since) => {
  const drop = VOLATILE_COLS[t] ?? []
  const out = new Map()
  // s klíčem: Map(klíč → json); bez klíče: Map(json → počet)
  const entries = snap.pk ? [...snap.rows.values()].map((j) => [j, 1]) : [...snap.rows.entries()]
  for (const [j, n] of entries) {
    const o = JSON.parse(j)
    for (const c of drop) delete o[c]
    const k = JSON.stringify(blindRow(o, since))
    out.set(k, (out.get(k) ?? 0) + n)
  }
  return out
}

/** Porovná oba stavy. Vrací {tables, same, differ:[{t, a, b, onlyA, onlyB}]}. */
export const compareState = async (dbA, dbB, since) => {
  const [A, B] = await Promise.all([snapshot(dbA), snapshot(dbB)])
  const differ = []
  let same = 0
  let artifacts = 0
  const names = [...new Set([...Object.keys(A), ...Object.keys(B)])].filter((t) => t !== "rs_migrations").sort()
  for (const t of names) {
    const ma = A[t] ? blindTable(t, A[t], since) : new Map()
    const mb = B[t] ? blindTable(t, B[t], since) : new Map()
    let onlyA = []
    let onlyB = []
    for (const [k, n] of ma) for (let i = mb.get(k) ?? 0; i < n; i++) onlyA.push(k)
    for (const [k, n] of mb) for (let i = ma.get(k) ?? 0; i < n; i++) onlyB.push(k)
    // Kompenzace workflow Medusy: dokončení košíku, které selže (zrušená platba), nechá odkazy
    // objednávky měkce smazané. Rust nic nezakládá — není co mazat. Počítá se zvlášť.
    if (LINK_TABLES.has(t)) {
      const deleted = (s) => JSON.parse(s).deleted_at !== null
      artifacts += onlyA.filter(deleted).length + onlyB.filter(deleted).length
      onlyA = onlyA.filter((s) => !deleted(s))
      onlyB = onlyB.filter((s) => !deleted(s))
    }
    const sum = (m) => [...m.values()].reduce((s, n) => s + n, 0)
    const ca = sum(ma)
    const cb = sum(mb)
    if (!onlyA.length && !onlyB.length) same++
    else differ.push({ t, a: ca, b: cb, onlyA, onlyB })
  }
  return { tables: names.length, same, differ, artifacts }
}

/** Krátký popis rozdílu tabulky: který sloupec se liší u „nejbližší“ dvojice řádků. */
export const explainTable = (d) => {
  const parse = (s) => JSON.parse(s)
  if (d.onlyA.length && d.onlyB.length) {
    const a = parse(d.onlyA[0])
    // nejpodobnější řádek B (nejvíc shodných sloupců)
    let best = null
    let score = -1
    for (const s of d.onlyB.slice(0, 50)) {
      const b = parse(s)
      const n = Object.keys(a).filter((k) => JSON.stringify(a[k]) === JSON.stringify(b[k])).length
      if (n > score) [best, score] = [b, n]
    }
    const cols = Object.keys({ ...a, ...best }).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(best[k]))
    return cols.slice(0, 4).map((k) => `${k}: A=${JSON.stringify(a[k])?.slice(0, 140)} B=${JSON.stringify(best[k])?.slice(0, 140)}`).join("; ")
  }
  const only = d.onlyA.length ? ["jen A", d.onlyA] : ["jen B", d.onlyB]
  return `${only[0]} ${only[1].length}×: ${only[1][0].slice(0, 260)}`
}
