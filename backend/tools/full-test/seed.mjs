// Krok 1 — čistý začátek: prázdná databáze → migrace Medusy → seed projektu → admin
// → testovací katalog a data obchodu přes admin API Medusy → dvě (tři) kopie.
// Navíc `backend-rs migrate` na další prázdné databázi a srovnání schématu s Medusou.
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import {
  ADMIN, DB, PORTS, adminDbUrl, assertOwnDb, backend, dbUrl, exe, medusaCli, medusaEnv, outDir, pg, rsRoot, repo, rustEnv,
} from "./config.mjs"
import { run, start, stop, waitHttp, freePort } from "./procs.mjs"

const log = (...a) => console.log("  ", ...a)

export const dropDb = async (admin, name) => {
  assertOwnDb(name)
  await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`, [name])
  await admin.query(`drop database if exists "${name}"`)
}

export const cloneDb = async (from, to) => {
  const admin = await pg(adminDbUrl)
  try {
    await dropDb(admin, to)
    await admin.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()`, [from])
    await admin.query(`create database "${to}" template "${from}"`)
  } finally {
    await admin.end()
  }
}

/** Medusa nad databází na pozadí (srovnání, seed). */
export const startMedusa = async (name, side, db, port, opts = {}) => {
  await freePort(port)
  const p = start(name, process.execPath, [medusaCli, "develop"], { cwd: backend, env: medusaEnv(side, db, port, opts) })
  const ms = await waitHttp(`http://localhost:${port}/health`, { proc: p, name, timeout: 300_000 })
  log(`${name} :${port} naběhla za ${Math.round(ms / 1000)} s`)
  return p
}

export const startRust = async (name, side, db, port, extra = {}) => {
  await freePort(port)
  const p = start(name, exe, [], { cwd: rsRoot, env: rustEnv(side, db, port, extra) })
  await waitHttp(`http://localhost:${port}/health`, { proc: p, name, timeout: 60_000 })
  log(`${name} :${port} naběhl`)
  return p
}

const api = (base, token) => async (method, p, body) => {
  const r = await fetch(base + p, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const t = await r.text()
  let j
  try { j = JSON.parse(t) } catch { j = t }
  if (r.status >= 400) throw new Error(`${method} ${p} → ${r.status} ${t.slice(0, 400)}`)
  return j
}

/** Data obchodu přes admin API (stejně jako je zakládá obsluha). */
const setupShop = async (base) => {
  const login = await api(base)("POST", "/auth/user/emailpass", ADMIN)
  const a = api(base, login.token)
  const out = {}

  // Doprava: čtyři druhy ČP (balikovna-address, cp-letter, vypočtené ceny), do zahraničí, Zásilkovna.
  out.rates = await a("POST", "/admin/shipping-rates", {
    posta: { small: 119, large: 159, fragile: 50 }, balikovna_adresa: { small: 99, large: 139, fragile: 50 },
    balikovna_box: { price: 79 }, dopis: { price: 49 },
  })
  out.international = await a("POST", "/admin/international-shipping", { countries: ["sk"], parcel_weight_kg: 1.5, packaging_kg: 0.3 })
  const { stock_locations } = await a("GET", "/admin/stock-locations?limit=10&fields=id,name,*fulfillment_sets,*fulfillment_sets.service_zones")
  const loc = stock_locations.find((l) => l.name === "Provozovna Město") ?? stock_locations[0]
  await a("POST", `/admin/stock-locations/${loc.id}/fulfillment-providers`, { add: ["packeta_packeta"] }).catch((e) => log(`Zásilkovna u skladu: ${e.message}`))
  const zone = loc.fulfillment_sets.flatMap((s) => s.service_zones ?? []).find((z) => z.name === "Česko")
  const { shipping_profiles } = await a("GET", "/admin/shipping-profiles?limit=10")
  const profile = shipping_profiles.find((p) => p.type === "default") ?? shipping_profiles[0]
  out.packeta = await a("POST", "/admin/shipping-options", {
    name: "Zásilkovna — výdejní místo", service_zone_id: zone.id, shipping_profile_id: profile.id, provider_id: "packeta_packeta",
    price_type: "flat", data: { id: "packeta_pickup" }, type: { label: "Zásilkovna", description: "Výdejní místo Zásilkovny", code: "zasilkovna" },
    prices: [{ currency_code: "czk", amount: 89 }],
    rules: [{ attribute: "enabled_in_store", operator: "eq", value: "true" }, { attribute: "is_return", operator: "eq", value: "false" }],
  }).catch((e) => (log(`Zásilkovna: ${e.message}`), null))

  // Výrobek ve slevě (sleva u výrobku = ceník) se skladem.
  const { sales_channels } = await a("GET", "/admin/sales-channels?limit=10")
  const sc = sales_channels.find((c) => c.name === "Default Sales Channel") ?? sales_channels[0]
  const { product } = await a("POST", "/admin/products", {
    title: "Hrnek ve slevě", handle: "full-hrnek-ve-sleve", status: "published", shipping_profile_id: profile.id,
    sales_channels: [{ id: sc.id }], options: [{ title: "Varianta", values: ["Standard"] }], metadata: { glaze: "modrá", shipping_class: "male" },
    variants: [{ title: "Standard", sku: "FULL-SLEVA", options: { Varianta: "Standard" }, manage_inventory: true, allow_backorder: false,
      prices: [{ amount: 600, currency_code: "czk" }, { amount: 24, currency_code: "eur" }] }],
  })
  const variant = (await a("GET", `/admin/products/${product.id}/variants/${product.variants[0].id}?fields=id,*inventory_items`)).variant
  const inv = variant.inventory_items?.[0]?.inventory_item_id
  if (inv) {
    await a("POST", `/admin/inventory-items/${inv}/location-levels/${loc.id}`, { stocked_quantity: 20 })
      .catch(() => a("POST", `/admin/inventory-items/${inv}/location-levels`, { location_id: loc.id, stocked_quantity: 20 }))
  }
  out.sale = await a("POST", `/admin/workbench/products/${product.id}/sale`, { percent: 20, enabled: true })

  // Dárkové poukazy (kódy jsou v obou kopiích stejné), slevové kódy.
  out.vouchers = []
  for (const value of [300, 5000, 1000]) {
    const v = await a("POST", "/admin/gift-vouchers", {
      kind: "physical", value, valid_until: new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10),
      buyer_name: "Celý test", payment: "cash", paid: true, send: false,
    })
    out.vouchers.push(v.gift_voucher.code)
  }
  await a("POST", "/admin/promotions", { code: "FULL10", type: "standard", status: "active", is_automatic: false,
    application_method: { type: "percentage", target_type: "order", allocation: "across", value: 10 } })
  await a("POST", "/admin/promotions", { code: "FULL50", type: "standard", status: "active", is_automatic: false, limit: 100,
    application_method: { type: "fixed", target_type: "order", allocation: "across", value: 50, currency_code: "czk" } })

  // Kurzy: další dva termíny (jeden s dětskou cenou, jeden malý na čekací listinu).
  const day = (d, h) => { const t = new Date(Date.now() + d * 864e5); t.setUTCHours(h, 0, 0, 0); return t.toISOString() }
  out.terms = []
  for (const t of [
    { title: "Sobotní kurz pro rodiny", location: "Provozovna Město", starts_at: day(30, 9), duration_minutes: 180, capacity: 8, price_single: 1200, price_two: 1100, price_child: 600, child_max_age: 12, status: "published" },
    { title: "Kurz glazování (malý)", location: "Provozovna Město", starts_at: day(40, 16), duration_minutes: 120, capacity: 1, price_single: 900, status: "published" },
  ]) out.terms.push((await a("POST", "/admin/courses/terms", t)).term?.id ?? null)
  return out
}

export async function seedPhase(R) {
  const step = R.section("1. Čistý začátek")
  const admin = await pg(adminDbUrl)
  for (const n of Object.values(DB)) await dropDb(admin, n)
  await admin.query(`create database "${DB.seed}"`)
  await admin.query(`create database "${DB.rsmig}"`)
  await admin.end()
  log(`databáze ${DB.seed} a ${DB.rsmig} prázdné`)

  const env = medusaEnv("s", DB.seed, PORTS.medusa)
  let t = Date.now()
  const mig = await run("seed-migrate", process.execPath, [medusaCli, "db:migrate", "--execute-safe-links"], { cwd: backend, env })
  step("medusa db:migrate", mig.code === 0, `${Math.round((Date.now() - t) / 1000)} s`)
  if (mig.code !== 0) throw new Error(`medusa db:migrate selhala:\n${mig.log.slice(-2000)}`)

  t = Date.now()
  const seed = await run("seed-seed", process.execPath, [medusaCli, "exec", "./src/scripts/seed.ts"], { cwd: backend, env })
  step("pnpm seed (seed.ts)", seed.code === 0, `${Math.round((Date.now() - t) / 1000)} s`)
  if (seed.code !== 0) throw new Error(`seed selhal:\n${seed.log.slice(-2000)}`)
  const user = await run("seed-user", process.execPath, [medusaCli, "user", "-e", ADMIN.email, "-p", ADMIN.password], { cwd: backend, env })
  step("místní admin", user.code === 0, ADMIN.email)

  const medusa = await startMedusa("seed-medusa", "s", DB.seed, PORTS.medusa)
  try {
    const base = `http://localhost:${PORTS.medusa}`
    t = Date.now()
    const cat = await run("seed-catalog", process.execPath, [path.join(repo, "tools/engine-diff/catalog.mjs"), "--count=60"], { cwd: repo, env: { MEDUSA_URL: base } })
    step("testovací katalog (engine-diff/catalog.mjs, 60 výrobků)", cat.code === 0, `${Math.round((Date.now() - t) / 1000)} s`)
    if (cat.code !== 0) throw new Error(`catalog.mjs:\n${cat.log.slice(-1500)}`)
    const shop = await setupShop(base)
    fs.writeFileSync(path.join(outDir, "seed-shop.json"), JSON.stringify(shop, null, 1))
    step("doprava (ČP 4 druhy, zahraničí, Zásilkovna), sleva u výrobku, 3 poukazy, 2 kódy, 2 termíny kurzů", Boolean(shop.packeta), shop.packeta ? "" : "Zásilkovna se nezaložila")
  } finally {
    await stop(medusa)
  }

  for (const to of [DB.medusa, DB.rust, DB.alone]) await cloneDb(DB.seed, to)
  step(`kopie ${DB.medusa}, ${DB.rust}, ${DB.alone} (TEMPLATE ${DB.seed})`, true)

  // backend-rs migrate na prázdné databázi → stejné schéma jako po migraci Medusy?
  const m = spawnSync(exe, ["migrate"], { cwd: rsRoot, env: { ...process.env, ...rustEnv("c", DB.rsmig, PORTS.alone) }, encoding: "utf8" })
  step("backend-rs migrate (prázdná DB)", m.status === 0, (m.stdout + m.stderr).trim().split(/\r?\n/).slice(-1)[0])
  const checks = {}
  for (const db of [DB.seed, DB.rsmig]) {
    const c = spawnSync(exe, ["check"], { cwd: rsRoot, env: { ...process.env, ...rustEnv("c", db, PORTS.alone) }, encoding: "utf8" })
    checks[db] = { code: c.status, out: (c.stdout + c.stderr).trim() }
    step(`backend-rs check nad ${db}`, c.status === 0, checks[db].out.split(/\r?\n/).filter((l) => /tabul|chyb|sloup|OK|✓|✗/i.test(l)).slice(0, 3).join(" · "))
  }
  const sd = await schemaDiff(dbUrl(DB.seed), dbUrl(DB.rsmig))
  step("schéma: Medusa db:migrate = backend-rs migrate", sd.length === 0, sd.length ? `${sd.length} rozdílů` : "tabulky, sloupce, typy, NULL, výchozí hodnoty, indexy, omezení")
  R.data.schemaDiff = sd
  R.data.checks = checks
}

/** Schéma dvou databází: tabulky, sloupce (typ, NULL, výchozí), indexy, omezení. */
export const schemaDiff = async (a, b) => {
  const read = async (url) => {
    const c = await pg(url)
    const rows = (sql) => c.query(sql).then((r) => r.rows)
    const cols = await rows(`select table_name t, column_name c, data_type ty, udt_name u, is_nullable n, column_default d, character_maximum_length l
                               from information_schema.columns where table_schema = 'public'`)
    const idx = await rows(`select tablename t, indexname i, indexdef d from pg_indexes where schemaname = 'public'`)
    const cons = await rows(`select conrelid::regclass::text t, conname n, pg_get_constraintdef(oid) d from pg_constraint where connamespace = 'public'::regnamespace`)
    await c.end()
    const out = new Map()
    for (const r of cols) out.set(`col ${r.t}.${r.c}`, `${r.ty}/${r.u}/${r.n}/${r.l ?? ""}/${(r.d ?? "").replace(/nextval\('[^']+'/, "nextval(")
      // výchozí run_id je ULID vylosovaný při migraci — v každé databázi jiný
      .replace(/'[0-9A-HJKMNP-TV-Z]{26}'::text/, "'<ulid>'::text")}`)
    for (const r of idx) out.set(`index ${r.t}.${r.i}`, r.d)
    for (const r of cons) out.set(`constraint ${r.t}.${r.n}`, r.d)
    return out
  }
  const [A, B] = [await read(a), await read(b)]
  const IGNORE = /^(col|index|constraint) "?rs_migrations/ // kniha migrací Rustu
  const d = []
  for (const [k, v] of A) if (!IGNORE.test(k) && B.get(k) !== v) d.push(B.has(k) ? `${k}: Medusa ${v} | Rust ${B.get(k)}` : `${k}: jen Medusa`)
  for (const k of B.keys()) if (!IGNORE.test(k) && !A.has(k)) d.push(`${k}: jen Rust`)
  return d.sort()
}
