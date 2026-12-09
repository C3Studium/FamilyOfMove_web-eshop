#!/usr/bin/env node
// Srovnání ZÁPISŮ adminu: Medusa vs Rust nad stejnou kopií databáze.
//
//   node tools/checkout-db.mjs --to=eshop_admin3_test          # jednou: kopie eshop
//   node tools/checkout-stack.mjs --mock-port=9317 --medusa-port=9316 \
//        --db=postgres://eshop:eshop-local@127.0.0.1:55432/eshop_admin3_test
//   target/release/backend-rs.exe                               # Rust :9306 (.env: ENGINE_WRITE=1, kopie DB, mock)
//   node tools/admin-write-check.mjs [--only=product] [--verbose] [--keep]
//
// Každý scénář: přípravek (fixture) se založí přes API Medusy pro obě strany zvlášť
// (jedinečná předpona `aw3<strana><čas>`), pak se TÁŽ akce pošle jednou Meduse (A),
// jednou Rustu (B). Porovná se:
//   1. odpověď (stav + JSON; id, časy a předpona nahrazené zástupci),
//   2. stav databáze — rozdíl celého snímku před akcí a po ní (nové, smazané a změněné
//      řádky, `admin-write-db.mjs`), id nahrazená podle obsahu řádku,
//   3. volání ven na mocku (e-maily, obnova obchodu, ČP…) — cesta a tělo.
// Mezi akcí a snímkem se čeká, než doběhnou subscribery (obnova obchodu je odložená).
import { connect, snapshot, diff } from "./admin-write-db.mjs"
import { scenarios } from "./admin-write-scenarios.mjs"
import { scenarios4 } from "./admin-write-scenarios-4.mjs"
import { scenarios5 } from "./admin-write-scenarios-5.mjs"
import { scenarios6 } from "./admin-write-scenarios-6.mjs"
import { editScenarios } from "./admin-write-scenarios-edits.mjs"
import { carrierScenarios } from "./admin-write-scenarios-carriers.mjs"
import crypto from "node:crypto"
import zlib from "node:zlib"
import fs from "node:fs"
import { scenarios7 } from "./admin-write-scenarios-7.mjs"
import { featStoreScenarios } from "./admin-write-scenarios-featstore.mjs"

// Admin díl 4 (soubory, dokumenty, moduly projektu).
scenarios.push(...scenarios4)
// Admin díl 5 (moduly projektu).
scenarios.push(...scenarios5)
// Admin díl 6 (poslední zápisy adminu).
scenarios.push(...scenarios6)
// Úpravy objednávky s pohybem peněz, kurzy, podání u ČP a Zásilkovna (díl „edits“).
scenarios.push(...editScenarios)
// Dopravci (nAPI ČP, Zásilkovna) a peníze kurzů — jen se stackem `--carriers` (díl „carriers“).
scenarios.push(...carrierScenarios)
// Admin díl 7 (poslední zápisy adminu bez Medusy).
scenarios.push(...scenarios7)
// Účet zákazníka, štítky bez objednávky, poptávka → objednávka, cena po domluvě s dopravou (díl „feat-store“).
scenarios.push(...featStoreScenarios)

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=") ?? d
const A = arg("a", "http://localhost:9316")
// Přípravky objednávek (`orders-fixtures.mjs`) jdou na tutéž Medusu.
process.env.MEDUSA_URL = A
const B = arg("b", "http://localhost:9306")
const MOCK = arg("mock", "http://127.0.0.1:9317")
const DB = arg("db", process.env.ADMIN_WRITE_DB || "postgres://eshop:eshop-local@127.0.0.1:55432/eshop_admin3_test")
const ONLY = arg("only", "")
const VERBOSE = process.argv.includes("--verbose")
// `--probe`: jen Medusa (A) a celý výpis — k čemu musí Rust dojít (vývoj nového scénáře).
const PROBE = process.argv.includes("--probe")
// `--carriers`: jen scénáře, které chtějí stack s přístupy dopravců; bez něj se přeskočí.
const CARRIERS = process.argv.includes("--carriers")
const SETTLE = Number(arg("settle", "3500"))
const EMAIL = "admin@localhost.test"
const PASSWORD = "local-admin-123"

if (!/_(test|checkout)$/.test(new URL(DB).pathname)) throw new Error("Srovnání zápisů jen nad kopií databáze (…_test).")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function login(base) {
  const r = await fetch(`${base}/auth/user/emailpass`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  const b = await r.json()
  if (!b.token) throw new Error(`přihlášení ${base}: ${r.status}`)
  return b.token
}

/** Klient adminu: `api(method, path, body)` → {status, body, engine}. */
function client(base, token) {
  return async (method, p, body, extraHeaders = {}) => {
    const isForm = body instanceof FormData
    const r = await fetch(`${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    })
    const text = await r.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = text
    }
    return { status: r.status, body: json, engine: r.headers.get("x-engine") }
  }
}

const mock = {
  reset: () => fetch(`${MOCK}/__mock/reset`, { method: "POST" }),
  // Telemetrie Medusy (telemetry.medusa-commerce.com) není chování obchodu a Rust ji nemá —
  // `MEDUSA_DISABLE_TELEMETRY` ji u serveru nevypne, proto se ze srovnání vynechá.
  calls: async () => {
    const c = await (await fetch(`${MOCK}/__mock/calls`)).json()
    return Array.isArray(c) ? c.filter((x) => !String(x?.path ?? "").includes("telemetry.medusa-commerce.com")) : c
  },
}

// ── normalizace ────────────────────────────────────────────────────────────────
// Id s předponou (`prod_…`) i holý ULID (moduly projektu bez předpony).
const ID_RE = /^([a-z][a-z0-9]*(_[a-z0-9]+)*_)?[0-9A-HJKMNP-TV-Z]{26}$/
const TS_KEYS = new Set(["created_at", "updated_at", "deleted_at", "canceled_at", "captured_at", "refunded_at", "shipped_at", "delivered_at", "packed_at", "completed_at", "requested_at", "received_at", "confirmed_at", "declined_at", "last_used_at", "revoked_at"])
const isTs = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v)

/** Hodnota bez id (pro řazení řádků podle obsahu). */
function blind(v, prefix) {
  if (typeof v === "string") {
    if (ID_RE.test(v)) return "<id>"
    if (isTs(v)) return "<ts>"
    return prefix ? v.split(prefix).join("PFX") : v
  }
  if (Array.isArray(v)) return v.map((x) => blind(x, prefix))
  if (v && typeof v === "object") {
    const o = {}
    for (const k of Object.keys(v).sort()) o[k] = TS_KEYS.has(k) && v[k] ? "<ts>" : blind(v[k], prefix)
    return o
  }
  return v
}

/** Hodnota s id nahrazenými známými zástupci (ostatní id a vlastní `id` řádku = `<id>`). */
function refine(v, map, prefix, key) {
  if (typeof v === "string") return key !== "id" && map.has(v) ? map.get(v) : ID_RE.test(v) ? "<id>" : isTs(v) ? "<ts>" : prefix ? v.split(prefix).join("PFX") : v
  if (Array.isArray(v)) return v.map((x) => refine(x, map, prefix))
  if (v && typeof v === "object") {
    const o = {}
    for (const k of Object.keys(v).sort()) o[k] = TS_KEYS.has(k) && v[k] ? "<ts>" : refine(v[k], map, prefix, k)
    return o
  }
  return v
}

/** Mapa id → zástupce: nové řádky (podle tabulky a obsahu) a id přípravku. */
function tokenMap(phases, prefix) {
  const map = new Map()
  for (const [tag, d] of phases) {
    // Dvojčata — řádky se stejným obsahem až na id (stav fáze objednávky, e-mail ke každé ze dvou
    // objednávek…): pořadí mezi nimi dělá až to, na co odkazují (zástupci známí po prvním
    // průchodu fáze). Bez toho by je určilo pořadí id (náhodná část ULID) a zástupce u dvojčat jiný.
    const ties = []
    for (const t of Object.keys(d).sort()) {
      const rows = d[t].added
        // Alarmy provozní hlídky („Nefunguje: …“) se nesrovnávají (`normDiff`) a druhá strana je
        // po první neposílá znovu — nesmí posunout čísla zástupců ostatních zvonků.
        .filter((r) => !(t === "notification" && String(r?.data?.title ?? "").startsWith("Nefunguje:")))
        .map((r) => ({ r, k: JSON.stringify(blind(r, prefix)) }))
        .sort((x, y) => (x.k < y.k ? -1 : x.k > y.k ? 1 : 0))
      let i = 0
      for (const { r } of rows) {
        i++
        if (typeof r.id === "string" && ID_RE.test(r.id) && !map.has(r.id)) map.set(r.id, `<${tag}:${t}#${i}>`)
      }
      for (let a = 0; a < rows.length; ) {
        let b = a + 1
        while (b < rows.length && rows[b].k === rows[a].k) b++
        if (b - a > 1) ties.push(rows.slice(a, b).map((x) => x.r))
        a = b
      }
      // Řádek odkazu smazaný a založený znovu se stejným klíčem: nové `id`.
      let j = 0
      for (const c of d[t].changed) {
        const id = c.after?.id
        if (typeof id === "string" && ID_RE.test(id) && !map.has(id)) map.set(id, `<${tag}:${t}~${++j}>`)
      }
    }
    for (const group of ties) {
      // Jen skupina, jejíž zástupce dal tento průchod (`<F:tabulka#n>`).
      const num = (r) => (typeof r.id === "string" ? map.get(r.id)?.match(/^<([A-Z]+):[a-z0-9_]+#(\d+)>$/) : null)
      if (!group.every((r) => num(r)?.[1] === tag)) continue
      const own = group
      const tokens = own.map((r) => map.get(r.id)).sort((x, y) => Number(x.match(/#(\d+)>$/)[1]) - Number(y.match(/#(\d+)>$/)[1]))
      const byRef = own.map((r) => ({ r, k: JSON.stringify(refine(r, map, prefix)) })).sort((x, y) => (x.k < y.k ? -1 : x.k > y.k ? 1 : 0))
      byRef.forEach(({ r }, n) => map.set(r.id, tokens[n]))
    }
  }
  return map
}

// Řádky položek v textech e-mailů („2× Miska · Standard“): pořadí položek objednávky Medusa
// neurčuje (fyzické pořadí řádků, u dvojčat jiné) — souvislý blok takových řádků seřadit.
const ITEM_LINE = /^\d+× /
function sortItemLines(s) {
  if (!s.includes("\n") || !s.split("\n").some((l) => ITEM_LINE.test(l))) return s
  const lines = s.split("\n")
  const out = []
  for (let i = 0; i < lines.length; ) {
    if (!ITEM_LINE.test(lines[i])) {
      out.push(lines[i++])
      continue
    }
    const run = []
    while (i < lines.length && ITEM_LINE.test(lines[i])) run.push(lines[i++])
    out.push(...run.sort())
  }
  return out.join("\n")
}

/**
 * PDF v base64: pdf-lib razítkuje čas vzniku (`/CreationDate`, `/ModDate`), a to uvnitř
 * zkomprimovaného proudu objektů. Proudy se rozbalí, časy nahradí a srovná se zbytek bajtů
 * (bez času je PDF bajt po bajtu totéž).
 */
function pdfDigest(b64) {
  const buf = Buffer.from(b64, "base64")
  if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") return null
  // Proud přesně podle `/Length` (zkomprimovaná data smí obsahovat cokoli, i „endstream“).
  const raw = buf.toString("latin1")
  let text = ""
  let at = 0
  const re = /\/Length (\d+)[^]*?>>\s*stream(\r\n|\n)/g
  for (let m; (m = re.exec(raw)); ) {
    const start = m.index + m[0].length
    const body = raw.slice(start, start + Number(m[1]))
    let plain = body
    try {
      plain = zlib.inflateSync(Buffer.from(body, "latin1")).toString("latin1")
    } catch {}
    // Tabulka odkazů (pozice objektů v bajtech) se posune s délkou zkomprimovaného času.
    if (/\/Type \/XRef/.test(raw.slice(raw.lastIndexOf(" obj", m.index), start))) plain = "<xref>"
    text += raw.slice(at, start) + plain
    at = start + Number(m[1])
    re.lastIndex = at
  }
  text = (text + raw.slice(at)).replace(/\/(CreationDate|ModDate) \(D:[^)]*\)/g, "/$1 (D:<čas>)")
    .replace(/\/Length \d+/g, "/Length <n>")
    .replace(/startxref\s+\d+/g, "startxref <n>")
  const digest = `pdf:${crypto.createHash("sha256").update(text, "latin1").digest("hex").slice(0, 16)}`
  if (process.env.PDF_DUMP) fs.writeFileSync(`${process.env.PDF_DUMP}/${digest.slice(4)}.txt`, text, "latin1")
  return digest
}

function norm(v, ctx, key) {
  if (typeof v === "string") {
    if (v.length > 100 && /pdf_base64$/.test(key ?? "")) return pdfDigest(v) ?? v
    if (ctx.map.has(v)) return ctx.map.get(v)
    if (key && TS_KEYS.has(key)) return "<ts>"
    if (isTs(v)) return "<ts>"
    // Id e-mailu od mocku = pořadí volání na mocku (`em_mock_<počet volání>`) — mezi e-mailem
    // a souběžnými voláními (obnova obchodu, iDoklad) závisí na rychlosti.
    if (key === "external_id" && /^em_mock_\d+$/.test(v)) return "em_mock_<n>"
    let s = v
    for (const [id, tok] of ctx.map) if (s.includes(id)) s = s.split(id).join(tok)
    if (ctx.prefix) s = s.split(ctx.prefix).join("PFX").split(ctx.prefix.toUpperCase()).join("PFX")
    for (const re of ctx.scrub ?? []) s = s.replace(re, "<x>")
    // Podepsaný odkaz na soukromý soubor (čas a podpis se liší).
    s = s.replace(/\?X-Amz-Algorithm=[^"\s]*/g, "?<podpis>")
    // Klíč souboru v soukromém úložišti (`faktura-20260001-<ULID>.pdf`) — náhodný u obou stran.
    s = s.replace(/-[0-9A-HJKMNP-TV-Z]{26}\.pdf\b/g, "-<klic>.pdf")
    return sortItemLines(s)
  }
  if (Array.isArray(v)) return v.map((x) => norm(x, ctx))
  if (v && typeof v === "object") {
    const o = {}
    for (const k of Object.keys(v).sort()) {
      if ((ctx.ignoreKeys ?? []).includes(k)) continue
      o[k] = TS_KEYS.has(k) && v[k] ? "<ts>" : norm(v[k], ctx, k)
    }
    // Objednávka v datech e-mailu (`data.order` faktury, potvrzení…): položky jdou v pořadí
    // řádků výsledku (týž dotaz jako Medusa) a to určuje fyzické pořadí řádků přípravku —
    // u dvojčat jiné. Seřadit podle obsahu jako u odpovědí (`sortOrderItems`).
    if (Array.isArray(o.items) && typeof v.email === "string" && "currency_code" in v) {
      o.items = [...o.items].sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))
    }
    return o
  }
  return v
}

/** Rozdíl DB → porovnatelná podoba: tabulka → seřazené řádky. */
const amountOf = (v) => (v && typeof v === "object" && "value" in v ? Number(v.value) : typeof v === "number" ? v : null)
function deltaOf(before, after) {
  const b = {}
  const a = {}
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const x = amountOf(before[k])
    const y = amountOf(after[k])
    if (x !== null && y !== null) a[k] = { delta: y - x }
    else {
      b[k] = before[k]
      a[k] = after[k]
    }
  }
  return [b, a]
}

/** Pořadí položek objednávky Medusa neurčuje (fyzické pořadí řádků) — seřadit podle obsahu. */
/** `sortArrays`: pole pod těmito klíči (kdekoli v odpovědi) seřadit podle obsahu — pořadí jde z přípravku. */
function sortArrays(v, keys) {
  if (!keys?.length || !v || typeof v !== "object") return v
  if (Array.isArray(v)) return v.map((x) => sortArrays(x, keys))
  for (const k of Object.keys(v)) {
    v[k] = sortArrays(v[k], keys)
    if (keys.includes(k) && Array.isArray(v[k])) v[k].sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))
  }
  return v
}

function sortOrderItems(body) {
  for (const key of ["order", "order_preview"]) {
    const items = body?.[key]?.items
    if (Array.isArray(items)) items.sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))
  }
  // Položky štítku (`{ title, quantity }`) — pořadí řádků objednávky jde z přípravku.
  if (Array.isArray(body?.items)) body.items.sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))
  return body
}

function normDiff(d, ctx, ignoreTables = []) {
  const out = {}
  for (const t of Object.keys(d).sort()) {
    if (ignoreTables.some((x) => (x instanceof RegExp ? x.test(t) : x === t))) continue
    const rows = []
    // Řádky, na které nic neodkazuje a jejichž pořadí určuje přípravek (akce změn
    // objednávky v pořadí položek): bez vlastního id.
    const dropId = (ctx.ignoreIds ?? []).includes(t)
    for (const r of d[t].added) {
      // Alarm provozní hlídky („Nefunguje: …“) se slučuje podle podpisu — druhá strana ho po
      // první neposílá znovu. Chybu dokládá deník (`activity_event` se stavem chyba).
      if (t === "notification" && String(r?.data?.title ?? "").startsWith("Nefunguje:")) continue
      const x = { op: "+", ...norm(r, ctx) }
      if (dropId) delete x.id
      rows.push(x)
    }
    for (const r of d[t].removed) rows.push({ op: "-", ...norm(r, ctx) })
    for (const c of d[t].changed) {
      const keyCols = ["id", "product_id", "variant_id", "order_id"].filter((k) => k in c.row)
      const key = Object.fromEntries(keyCols.map((k) => [k, norm(c.row[k], ctx)]))
      // `ignoreChangedIds`: řádky přípravku, které se liší jen id (sady cen, hodnoty možností výrobku) —
      // zástupce dostanou podle pořadí id (náhodná část ULID v téže ms), u dvojčat jinak. Srovná se
      // změna bez vlastního id (zbylé klíče — `product_id`… — zůstávají).
      if ((ctx.ignoreChangedIds ?? []).includes(t)) delete key.id
      let before = norm(c.before, ctx)
      let after = norm(c.after, ctx)
      // JSON sloupec (metadata): jen klíče, které se změnily — zbytek je stav přípravku, který
      // u dvojčat může být jiný (souběžné subscribery Medusy ztrácejí zápisy metadat).
      for (const k of Object.keys(after ?? {})) {
        const x = before?.[k]
        const y = after[k]
        const plain = (v) => v && typeof v === "object" && !Array.isArray(v) && !("value" in v && "precision" in v)
        if (plain(x) && plain(y)) {
          const bx = {}
          const ay = {}
          for (const kk of new Set([...Object.keys(x), ...Object.keys(y)])) {
            if (JSON.stringify(x[kk]) !== JSON.stringify(y[kk])) {
              bx[kk] = x[kk]
              ay[kk] = y[kk]
            }
          }
          before[k] = bx
          after[k] = ay
        }
      }
      // Sdílený řádek (sklad), který mění obě strany po sobě: srovnává se jen o kolik.
      if ((ctx.deltaTables ?? []).includes(t)) [before, after] = deltaOf(before, after)
      // Změna jen v časech (updated_at) — porovná se, jen že nastala.
      rows.push({ op: "~", ...key, before, after })
    }
    // Tabulka, ze které po vynechání (alarmy) nic nezbylo, se nesrovnává.
    if (rows.length) out[t] = rows.map((r) => JSON.stringify(r)).sort()
  }
  return out
}

function normCalls(calls, ctx) {
  return calls
    // PDF dokladů kreslí v Rustu služba obchodu (`/api/internal/pdf/render`), Medusa pdf-lib
    // u sebe — stejné bajty ověřuje `pdf-copies-check.mjs`; volání se nesrovnává.
    .filter((c) => c.path !== "/api/internal/pdf/render")
    // Token iDokladu si oba backendy drží v paměti (hodinu) — volání závisí na tom, kdo se ptal dřív.
    .filter((c) => !c.path.startsWith("/ext/identity.idoklad.cz/"))
    .map((c) => {
      let body = c.body
      try {
        body = JSON.parse(c.body)
      } catch {}
      // Faktura iDoklad: číslo objednávky (VS) a pořadí položek jdou z dvojčete
      // (pořadí řádků objednávky Medusa neurčuje).
      if (body && typeof body === "object" && Array.isArray(body.Items)) {
        body = { ...body, Items: [...body.Items].sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)) }
        for (const k of ["OrderNumber", "VariableSymbol"]) if (k in body) body[k] = "<vs>"
      }
      // Medusa jde přes pojistku (`/ext/<host>/…`), Rust rovnou na mock.
      const p = c.path.replace(/^\/ext\/obchod\.test/, "")
      // nAPI ČP: podpis ověřil mock (`sig` = „ok“, nebo co nesedí).
      return JSON.stringify(norm({ method: c.method, path: p, query: c.query || "", body, ...(c.sig ? { sig: c.sig } : {}) }, ctx))
    })
    // Obnova obchodu po zápisu (`obnovaObchoduPoZapisu`): jedno `{"everything": true}` 700 ms po
    // POSLEDNÍM úspěšném zápisu — víc zápisů akce se sloučí podle toho, jak rychle server
    // odpovídá (Medusa i Rust stejně, jen jinak rychle). Srovnává se, že přišla, ne kolikrát.
    .filter((s, i, all) => s !== OBNOVA_VSEHO || all.indexOf(s) === i)
    .sort()
}
const OBNOVA_VSEHO = JSON.stringify({ body: { everything: true }, method: "POST", path: "/api/revalidate", query: "" })

function firstDiff(a, b, p = "") {
  if (JSON.stringify(a) === JSON.stringify(b)) return null
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b) || a === null || b === null || typeof a !== "object")
    return `${p || "."}: ${JSON.stringify(a)?.slice(0, 300)} ≠ ${JSON.stringify(b)?.slice(0, 300)}`
  if (Array.isArray(a)) {
    if (a.length !== b.length) {
      const sa = new Set(a.map((x) => JSON.stringify(x)))
      const sb = new Set(b.map((x) => JSON.stringify(x)))
      const onlyA = a.filter((x) => !sb.has(JSON.stringify(x))).slice(0, 3)
      const onlyB = b.filter((x) => !sa.has(JSON.stringify(x))).slice(0, 3)
      return `${p}: délka ${a.length} ≠ ${b.length}; jen A ${JSON.stringify(onlyA).slice(0, 900)}; jen B ${JSON.stringify(onlyB).slice(0, 900)}`
    }
    for (let i = 0; i < a.length; i++) {
      const d = firstDiff(a[i], b[i], `${p}[${i}]`)
      if (d) return d
    }
    return null
  }
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(k in a)) return `${p}.${k}: chybí v A (B=${JSON.stringify(b[k])?.slice(0, 200)})`
    if (!(k in b)) return `${p}.${k}: chybí v B (A=${JSON.stringify(a[k])?.slice(0, 200)})`
    const d = firstDiff(a[k], b[k], `${p}.${k}`)
    if (d) return d
  }
  return null
}

// ── běh ────────────────────────────────────────────────────────────────────────
const db = await connect(DB)
const tokA = await login(A)
const apiMedusa = client(A, tokA)
const sides = { A: apiMedusa, B: client(B, tokA) }
// Odpovídá Rust vůbec?
const health = await fetch(`${B}/health`).then((r) => r.ok).catch(() => false)
if (!health && !PROBE) throw new Error(`Rust ${B} neběží`)

const results = []
const stamp = Date.now().toString(36).slice(-5)
for (const sc of scenarios) {
  // `--only=` = část názvu scénáře nebo oblast (víc hodnot čárkou).
  if (ONLY && !ONLY.split(",").some((o) => sc.name.includes(o) || sc.area === o)) continue
  if ((sc.needs === "carriers") !== CARRIERS) continue
  const run = {}
  try {
    for (const side of PROBE ? ["A"] : ["A", "B"]) {
      const prefix = `aw3${side.toLowerCase()}${stamp}${results.length}`
      // Mock iDokladu vrací každé faktuře totéž `Id` (7001), takže e-mail s fakturou má u všech
      // objednávek klíč `invoice:7001` a `createNotifications` (Medusa i Rust) ho po prvním
      // odeslání v kopii DB přeskočí — podle toho, který scénář a která strana byla dřív. Skutečné
      // faktury mají id jedinečná: před přípravkem každé strany se starý záznam klíče odklidí.
      await db.query(`delete from notification where idempotency_key like 'invoice:%'`)
      const s0 = await snapshot(db)
      // Přípravek vždy přes Medusu (stejný kód, stejné vedlejší účinky).
      const fx = sc.fixture ? await sc.fixture({ api: apiMedusa, prefix, db }) : {}
      await sleep(sc.fixtureSettle ?? SETTLE)
      const s1 = await snapshot(db)
      await mock.reset()
      // `base` = adresa strany (Store API, oznámení ComGate), `mock` = mock služeb.
      const res = await sc.action({ api: sides[side], prefix, fx, db, side, base: side === "A" ? A : B, mock: MOCK })
      await sleep(sc.settle ?? SETTLE)
      const s2 = await snapshot(db)
      const calls = await mock.calls()
      const dFix = diff(s0, s1)
      const dAct = diff(s1, s2)
      const map = tokenMap([["F", dFix], ["N", dAct]], prefix)
      for (const [k, v] of Object.entries(sc.extraIds?.({ fx, res }) ?? {})) if (v) map.set(v, `<${k}>`)
      const ctx = { map, prefix, ignoreKeys: sc.ignoreKeys, scrub: sc.scrub, deltaTables: sc.deltaTables, ignoreIds: sc.ignoreIds, ignoreChangedIds: sc.ignoreChangedIds }
      const responses = (Array.isArray(res) ? res : [res]).map((r) => ({ status: r.status, engine: r.engine, body: sortArrays(sortOrderItems(norm(r.body, ctx)), sc.sortArrays) }))
      run[side] = {
        responses,
        // `errorAlarms` (chybový scénář): alarm dne založí jen první strana, druhá ho sloučí — zvonek
        // a řádky `alarm:` deníku se nesrovnávají.
        db: normDiff(dAct, ctx, [/^activity_event$/, ...(sc.errorAlarms ? ["notification"] : []), ...(sc.ignoreTables ?? [])]),
        // Deník: jen nové řádky, bez vlastního id a doby trvání.
        denik: (dAct.activity_event?.added ?? [])
          .filter((r) => !(sc.errorAlarms && String(r.action).startsWith("alarm:")))
          .map(({ id, duration_ms, ...r }) => JSON.stringify(norm(r, ctx)))
          .sort(),
        // `ignoreCalls`: volání, která dělá jen jedna strana z povahy věci (Rust kreslí PDF
        // službou obchodu, Medusa v procesu) — bajty PDF hlídá attachment/pdf-copies-check.
        calls: normCalls(calls.filter((c) => !(sc.ignoreCalls ?? []).some((re) => re.test(c.path))), ctx),
        fx,
        prefix,
      }
      if (sc.cleanup) await sc.cleanup({ api: apiMedusa, fx, prefix, db }).catch(() => {})
    }
    if (PROBE) {
      console.log(`PROBE ${sc.name}`)
      console.log(JSON.stringify({ responses: run.A.responses, db: run.A.db, denik: run.A.denik, calls: run.A.calls }, null, 1))
      continue
    }
    // `cut` = záměrný řez: neplatný vstup je v Rustu 400 `invalid_data` s vlastní krátkou hláškou
    // místo textu validátoru Medusy — u odpovědí 400 na obou stranách se nesrovnává `message`
    // a `type` smí v Meduse chybět (vlastní routy projektu vrací jen `{ message }`), v Rustu je
    // `invalid_data`. Stav, zbytek těla, databáze, deník a volání se srovnávají dál.
    const cutBody = (ra, rb) => {
      if (!sc.cut || ra.status !== 400 || rb?.status !== 400 || !ra.body || typeof ra.body !== "object" || !rb.body || typeof rb.body !== "object") return null
      const strip = ({ message, ...rest }) => rest
      const [x, y] = [strip(ra.body), strip(rb.body)]
      if (y.type === "invalid_data" && (x.type === undefined || x.type === "invalid_data")) {
        delete x.type
        delete y.type
      }
      return [x, y]
    }
    const pairs = run.A.responses.map((r, i) => cutBody(r, run.B.responses[i]))
    const view = (rs, k) => rs.map((r, i) => ({ status: r.status, body: pairs[i] ? pairs[i][k] : r.body }))
    const parts = {
      odpověď: firstDiff(view(run.A.responses, 0), view(run.B.responses, 1)),
      databáze: firstDiff(run.A.db, run.B.db),
      deník: firstDiff(run.A.denik, run.B.denik),
      volání: firstDiff(run.A.calls, run.B.calls),
    }
    const engines = run.B.responses.map((r) => r.engine)
    // Rust Medusu nahrazuje celý — každou odpověď dává sám.
    const rust = engines.every((e) => e === "rust")
    const ok = Object.values(parts).every((x) => !x)
    // `AW_DUMP=<soubor>`: u rozdílu celé obě strany (odpovědi, databáze, deník, volání) do souboru.
    if (!ok && process.env.AW_DUMP) {
      const side = (r) => ({ responses: r.responses, db: r.db, denik: r.denik, calls: r.calls })
      const fs = await import("node:fs")
      fs.appendFileSync(process.env.AW_DUMP, JSON.stringify({ name: sc.name, A: side(run.A), B: side(run.B) }) + "\n")
    }
    results.push({ name: sc.name, area: sc.area, ok, rust, parts })
    console.log(`${ok ? (rust ? "OK  " : "OK~M") : "DIFF"} ${sc.area.padEnd(10)} ${sc.name}${rust ? "" : `  (B odpověděl: ${engines.join(",")})`}`)
    if (!ok) for (const [k, v] of Object.entries(parts)) if (v) console.log(`       ${k}: ${v.slice(0, VERBOSE ? 4000 : 700)}`)
    if (VERBOSE) console.log(JSON.stringify({ callsA: run.A.calls, callsB: run.B.calls, A: run.A.db, denikA: run.A.denik, B: run.B.db, denikB: run.B.denik, respA: run.A.responses }, null, 1))
  } catch (e) {
    results.push({ name: sc.name, area: sc.area, ok: false, rust: false, error: String(e?.stack ?? e) })
    console.log(`ERR  ${sc.area.padEnd(10)} ${sc.name}: ${String(e?.stack ?? e).slice(0, 600)}`)
  }
}

const byArea = {}
for (const r of results) {
  const a = (byArea[r.area] ??= { n: 0, ok: 0, rust: 0 })
  a.n++
  if (r.ok && r.rust) a.ok++
  if (r.rust) a.rust++
}
console.log("\nOblast      scénářů  Rust odpověděl  shodně (Rust)")
for (const [k, v] of Object.entries(byArea)) console.log(`${k.padEnd(12)}${String(v.n).padStart(7)}${String(v.rust).padStart(16)}${String(v.ok).padStart(15)}`)
const total = results.length
const okRust = results.filter((r) => r.ok && r.rust).length
console.log(`Celkem ${okRust}/${total} shodně a v Rustu`)
await db.end()
process.exit(okRust === total ? 0 : 1)
