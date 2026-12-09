// Přihlášení a účet zákazníka: Medusa (A) a Rust (B) vedle sebe nad stejnou databází.
//
//   node backend-rs/tools/auth-check.mjs                    # A=:9000, B=:9302, mock e-mailů :9399
//   node backend-rs/tools/auth-check.mjs --keep             # testovací zákazníky nemazat
//
// Rust musí posílat e-maily do mocku: v backend-rs/.env `STOREFRONT_INTERNAL_URL=http://127.0.0.1:9399`.
// Pro každý backend se založí čerstvý zákazník `rs-test+<čas>-<a|b>@localhost.test` a projde se
// celá cesta (registrace → zákazník → přihlášení → /me → úprava → adresy → token → session →
// ověření e-mailu → obnova hesla → změna hesla). Odpovědi se porovnají po normalizaci
// (id, časy, e-maily, tokeny). Pak se tokeny použijí křížem (Medusa ↔ Rust).
// Nakonec se testovací zákazníci měkce smažou přes admin API Medusy.

import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || "").split("=").slice(1).join("=") || d
const A = arg("a", "http://localhost:9000")
const B = arg("b", "http://localhost:9302")
const MOCK_PORT = Number(arg("mock-port", "9399"))
const KEEP = process.argv.includes("--keep")
const env = Object.fromEntries(
  fs.readFileSync(path.join(repo, "backend/.env"), "utf8").split(/\r?\n/).filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"(.*)"$/, "$1")]),
)
const SECRET = env.SERVICE_PAIR_SECRET || env.REVALIDATE_SECRET

// ── mock obchodu: /api/internal/email/send ────────────────────────────────────────────
const mails = []
const mock = http.createServer((req, res) => {
  let raw = ""
  req.on("data", (c) => (raw += c))
  req.on("end", () => {
    const ok = req.headers.authorization === `Bearer ${SECRET}`
    let body = null
    try { body = JSON.parse(raw) } catch {}
    mails.push({ path: req.url, auth: ok, contentType: req.headers["content-type"], body })
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" })
    res.end(JSON.stringify(ok ? { id: null, status: "dry_run", subject: "test" } : { message: "bad secret" }))
  })
})
await new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r))
const waitMail = async (pred, ms = 5000) => {
  const t = Date.now()
  while (Date.now() - t < ms) {
    const m = mails.find(pred)
    if (m) return m
    await new Promise((r) => setTimeout(r, 50))
  }
  return null
}

// ── HTTP ──────────────────────────────────────────────────────────────────────────────
const admin = (await (await fetch(`${A}/auth/user/emailpass`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: env.MEDUSA_ADMIN_EMAIL || "admin@localhost.test", password: env.MEDUSA_ADMIN_PASSWORD || "local-admin-123" }),
})).json()).token
const keys = (await (await fetch(`${A}/admin/api-keys?type=publishable`, { headers: { authorization: `Bearer ${admin}` } })).json()).api_keys
const PK = (keys.find((k) => k.title === "Webshop") ?? keys[0]).token

const call = async (base, method, p, { body, token, cookie, pk = true, headers = {} } = {}) => {
  const h = { ...headers }
  if (body !== undefined) h["content-type"] = "application/json"
  if (pk) h["x-publishable-api-key"] = PK
  if (token) h.authorization = `Bearer ${token}`
  if (cookie) h.cookie = cookie
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await r.text()
  let json
  try { json = JSON.parse(text) } catch { json = text }
  return { status: r.status, engine: r.headers.get("x-engine") ?? "medusa", setCookie: r.headers.get("set-cookie"), body: json }
}
const claims = (t) => JSON.parse(Buffer.from(t.split(".")[1], "base64url"))

// ── normalizace ───────────────────────────────────────────────────────────────────────
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const norm = (v, k = "") => {
  if (Array.isArray(v)) {
    const a = v.map((x) => norm(x))
    // pořadí vztahů (adresy) Medusa negarantuje
    return a.sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))
  }
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((key) => [key, norm(v[key], key)]))
  if (typeof v === "string") {
    if (ISO.test(v)) return "<čas>"
    if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(v)) return { jwt: norm(claims(v)) }
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) return "<uuid>"
    let s = v.replace(/rs-test\+\d+-[ab]@localhost\.test/g, "<email>").replace(/rs-test%2B\d+-[ab]%40localhost\.test/g, "<email>")
    s = s.replace(/\b(cus|cuaddr|authid|authprt)_[0-9A-Z]{26}\b/g, "<$1>").replace(/token=[^&]+/, "token=<token>")
    return s
  }
  if (typeof v === "number" && (k === "iat" || k === "exp")) return "<n>"
  return v
}

let same = 0, total = 0
const fails = []
const pair = {}
const compare = (label, a, b, { engine = "rust" } = {}) => {
  total++
  const na = JSON.stringify(norm(a.body)), nb = JSON.stringify(norm(b.body))
  const eq = a.status === b.status && na === nb
  const engOk = !engine || b.engine === engine
  if (eq && engOk) same++
  else fails.push(label)
  console.log(`${eq && engOk ? "✓" : "✗"} ${label.padEnd(62)} A ${a.status} | B ${b.status} ${b.engine}`)
  if (!eq) console.log(`    A: ${na.slice(0, 400)}\n    B: ${nb.slice(0, 400)}`)
}
const check = (label, ok, detail = "") => {
  total++
  if (ok) same++
  else fails.push(label)
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? `  (${detail})` : ""}`)
}

// ── stejná cesta proti oběma backendům ───────────────────────────────────────────────
const stamp = Date.now()
const who = { A: { base: A, email: `rs-test+${stamp}-a@localhost.test` }, B: { base: B, email: `rs-test+${stamp}-b@localhost.test` } }
const both = async (label, fn, opts) => {
  const [a, b] = [await fn(who.A, "A"), await fn(who.B, "B")]
  compare(label, a, b, opts)
  return [a, b]
}
const PASS = "secret123"
console.log(`A=${A}  B=${B}  mock e-mailů :${MOCK_PORT}\n`)

let [ra, rb] = await both("register", (s) => call(s.base, "POST", "/auth/customer/emailpass/register", { body: { email: s.email, password: PASS }, pk: false }))
who.A.reg = ra.body.token, who.B.reg = rb.body.token
await both("register znovu (identita bez zákazníka = převzetí)", (s) => call(s.base, "POST", "/auth/customer/emailpass/register", { body: { email: s.email, password: PASS }, pk: false }))
await both("login před založením zákazníka", (s) => call(s.base, "POST", "/auth/customer/emailpass", { body: { email: s.email, password: PASS }, pk: false }))
await both("/me s tokenem z registrace → 401", (s) => call(s.base, "GET", "/store/customers/me", { token: s.reg }))
await both("create: neznámé pole", (s) => call(s.base, "POST", "/store/customers", { token: s.reg, body: { email: s.email, extra: 1 } }))
await both("create: špatný e-mail", (s) => call(s.base, "POST", "/store/customers", { token: s.reg, body: { email: "bad" } }))
await both("create: bez e-mailu", (s) => call(s.base, "POST", "/store/customers", { token: s.reg, body: { first_name: "X" } }))
await both("create: bez přihlášení → 401", (s) => call(s.base, "POST", "/store/customers", { body: { email: s.email } }))
for (const s of Object.values(who)) s.vtoken = crypto.randomUUID()
;[ra, rb] = await both("create (jako signup obchodu, s ověřovacím tokenem)", (s) => call(s.base, "POST", "/store/customers", {
  token: s.reg,
  body: {
    email: s.email, first_name: "Test", last_name: "Rust", phone: "+420123456789",
    metadata: { email_verified: false, email_verification_token: s.vtoken, email_verification_expires_at: new Date(Date.now() + 864e5).toISOString(), locale: "cs", country_code: "cz" },
  },
}))
who.A.id = ra.body.customer?.id, who.B.id = rb.body.customer?.id
await both("create znovu → 422 duplicita", (s) => call(s.base, "POST", "/store/customers", { token: s.reg, body: { email: s.email } }))
const vmail = await waitMail((m) => m.body?.template === "email-verification" && m.body?.to === who.B.email)
check("Rust: e-mail email-verification předán obchodu", !!vmail && vmail.auth && vmail.path === "/api/internal/email/send",
  vmail ? JSON.stringify(vmail.body).slice(0, 300) : "nic nepřišlo")

;[ra, rb] = await both("login", (s) => call(s.base, "POST", "/auth/customer/emailpass", { body: { email: s.email, password: PASS }, pk: false }))
who.A.token = ra.body.token, who.B.token = rb.body.token
await both("login špatné heslo", (s) => call(s.base, "POST", "/auth/customer/emailpass", { body: { email: s.email, password: "x" }, pk: false }))
await both("login neznámý e-mail", (s) => call(s.base, "POST", "/auth/customer/emailpass", { body: { email: `nikdo-${stamp}@localhost.test`, password: "x" }, pk: false }))
await both("login bez hesla", (s) => call(s.base, "POST", "/auth/customer/emailpass", { body: { email: s.email }, pk: false }))
await both("register: identita se zákazníkem už existuje", (s) => call(s.base, "POST", "/auth/customer/emailpass/register", { body: { email: s.email, password: PASS }, pk: false }))
await both("create s přihlášeným zákazníkem → 400", (s) => call(s.base, "POST", "/store/customers", { token: s.token, body: { email: s.email } }))

await both("GET /me?fields=*orders", (s) => call(s.base, "GET", "/store/customers/me?fields=*orders", { token: s.token }))
await both("GET /me?fields=id,email", (s) => call(s.base, "GET", "/store/customers/me?fields=id,email", { token: s.token }))
await both("GET /me?nesmysl=1 → 400", (s) => call(s.base, "GET", "/store/customers/me?nesmysl=1", { token: s.token }))
await both("GET /me bez klíče → 400", (s) => call(s.base, "GET", "/store/customers/me", { token: s.token, pk: false }))
await both("GET /me bez tokenu → 401", (s) => call(s.base, "GET", "/store/customers/me"))
await both("GET /me s nesmyslným tokenem → 401", (s) => call(s.base, "GET", "/store/customers/me", { token: "garbage" }))
await new Promise((r) => setTimeout(r, 300)) // poslední návštěva se zapisuje po odpovědi
await both("GET /me (last_seen_at zapsáno)", (s) => call(s.base, "GET", "/store/customers/me", { token: s.token }))
await both("POST /me úprava + metadata (slučování)", (s) => call(s.base, "POST", "/store/customers/me", { token: s.token, body: { first_name: "Upraveno", phone: null, metadata: { x: 1, locale: "" } } }))
await both("POST /me špatný typ", (s) => call(s.base, "POST", "/store/customers/me", { token: s.token, body: { first_name: 5 } }))
await both("POST /me e-mail nejde měnit", (s) => call(s.base, "POST", "/store/customers/me", { token: s.token, body: { email: "x@y.cz" } }))

;[ra, rb] = await both("adresa 1 (výchozí doručovací)", (s) => call(s.base, "POST", "/store/customers/me/addresses", {
  token: s.token, body: { first_name: "A", address_1: "Ulice 1", city: "Praha", country_code: "cz", postal_code: "11000", is_default_shipping: true },
}))
const addrOf = (r, name) => r.body.customer.addresses.find((x) => x.first_name === name)?.id
who.A.a1 = addrOf(ra, "A"), who.B.a1 = addrOf(rb, "A")
;[ra, rb] = await both("adresa 2 (výchozí obě) ruší výchozí u 1", (s) => call(s.base, "POST", "/store/customers/me/addresses", {
  token: s.token, body: { first_name: "B", address_1: "Ulice 2", city: "Brno", country_code: "CZ", is_default_shipping: true, is_default_billing: true, metadata: { a: 1 } },
}))
await both("adresa: neznámé pole", (s) => call(s.base, "POST", "/store/customers/me/addresses", { token: s.token, body: { first_name: "C", bogus: 1 } }))
await both("úprava adresy 1 (výchozí fakturační, telefon null)", (s) => call(s.base, "POST", `/store/customers/me/addresses/${s.a1}`, {
  token: s.token, body: { city: "Plzeň", is_default_billing: true, phone: null, metadata: { m: 2 } },
}))
await both("úprava cizí/neexistující adresy → 404", (s) => call(s.base, "POST", "/store/customers/me/addresses/cuaddr_nope", { token: s.token, body: { city: "X" } }))
await both("GET adresy", (s) => call(s.base, "GET", "/store/customers/me/addresses", { token: s.token }))
await both("GET adresy ?q=Plz&fields=id,city", (s) => call(s.base, "GET", "/store/customers/me/addresses?q=Plz&fields=id,city", { token: s.token }))
await both("GET adresa 1 ?fields=city", (s) => call(s.base, "GET", `/store/customers/me/addresses/${s.a1}?fields=city`, { token: s.token }))
await both("DELETE adresa 1", (s) => call(s.base, "DELETE", `/store/customers/me/addresses/${s.a1}`, { token: s.token }))
await both("DELETE adresa 1 znovu → 404", (s) => call(s.base, "DELETE", `/store/customers/me/addresses/${s.a1}`, { token: s.token }))

;[ra, rb] = await both("refresh tokenu", (s) => call(s.base, "POST", "/auth/token/refresh", { token: s.token, pk: false }))
check("refresh: nový token platí na /me (Rust)", (await call(B, "GET", "/store/customers/me?fields=id", { token: rb.body.token })).status === 200)
await both("refresh tokenu z registrace (už se zákazníkem)", (s) => call(s.base, "POST", "/auth/token/refresh", { token: s.reg, pk: false }))
await both("refresh bez přihlášení → 401", (s) => call(s.base, "POST", "/auth/token/refresh", { pk: false }))

;[ra, rb] = await both("POST /auth/session", (s) => call(s.base, "POST", "/auth/session", { token: s.token, pk: false }))
const cookieOf = (r) => (r.setCookie || "").split(";")[0]
check("session cookie tvaru express-session", /^connect\.sid=s%3A[\w-]{32}\.[\w%]+$/.test(cookieOf(rb)), cookieOf(rb).slice(0, 40))
who.A.cookie = cookieOf(ra), who.B.cookie = cookieOf(rb)
await both("GET /me přes session cookie", (s) => call(s.base, "GET", "/store/customers/me?fields=id,email", { cookie: s.cookie }))
await both("DELETE /auth/session", (s) => call(s.base, "DELETE", "/auth/session", { cookie: s.cookie, pk: false }))
await both("GET /me po odhlášení session → 401", (s) => call(s.base, "GET", "/store/customers/me?fields=id", { cookie: s.cookie }))
await both("DELETE /auth/session bez session → 401", (s) => call(s.base, "DELETE", "/auth/session", { pk: false }))

await both("by-email registrovaný", (s) => call(s.base, "GET", `/store/customers/by-email?email=${encodeURIComponent(s.email)}`))
await both("by-email bez e-mailu → 400", (s) => call(s.base, "GET", "/store/customers/by-email"))
{
  // Medusa bez Resendu e-mail neodešle a route vrátí 500; Rust ho předá obchodu (mock).
  const a = await call(A, "POST", "/store/customers/resend-verification-email", { body: { email: who.A.email } })
  const b = await call(B, "POST", "/store/customers/resend-verification-email", { body: { email: who.B.email } })
  const m = await waitMail((x) => x.body?.template === "email-verification" && x.body?.to === who.B.email && mails.filter((y) => y.body?.to === who.B.email && y.body?.template === "email-verification").length > 1)
  check("resend-verification-email (Rust 200 + e-mail se stejným tokenem)", b.status === 200 && b.body.message === "Ověřovací e-mail je na cestě." && !!m && m.body.data.verification_url.includes(who.B.vtoken),
    `A ${a.status} ${JSON.stringify(a.body)} (Medusa bez Resendu) | B ${b.status} ${b.engine}`)
}
await both("resend-verification-email neznámá adresa → 404", (s) => call(s.base, "POST", "/store/customers/resend-verification-email", { body: { email: `nikdo-${stamp}@localhost.test` } }))
await both("verify-email špatný token → 400", (s) => call(s.base, "POST", "/store/customers/verify-email", { body: { email: s.email, token: "spatny" } }))
await both("verify-email", (s) => call(s.base, "POST", "/store/customers/verify-email", { body: { email: s.email, token: s.vtoken } }))
await both("verify-email podruhé (už ověřený)", (s) => call(s.base, "POST", "/store/customers/verify-email", { body: { email: s.email, token: s.vtoken } }))
const welcome = await waitMail((m) => m.body?.template === "welcome" && m.body?.to === who.B.email)
check("Rust: e-mail welcome předán obchodu", !!welcome, welcome ? JSON.stringify(welcome.body) : "nic")

let r
await both("password-reset neznámá adresa", (s) => call(s.base, "POST", "/store/password-reset", { body: { identifier: `nikdo-${stamp}@localhost.test` } }))
await both("password-reset špatný tvar", (s) => call(s.base, "POST", "/store/password-reset", { body: { identifier: `x${stamp}` } }))
await both("password-reset účet", (s) => call(s.base, "POST", "/store/password-reset", { body: { identifier: s.email } }))
await both("reset-password (vestavěná routa) → 201", (s) => call(s.base, "POST", "/auth/customer/emailpass/reset-password", { body: { identifier: `jiny-${stamp}@localhost.test` }, pk: false }))
await both("reset-password bez identifier → 400", (s) => call(s.base, "POST", "/auth/customer/emailpass/reset-password", { body: {}, pk: false }))
const rmail = await waitMail((m) => m.body?.template === "password-reset" && m.body?.to === who.B.email)
check("Rust: e-mail password-reset předán obchodu", !!rmail && /\/cz\/reset-password\?token=/.test(rmail.body.data.reset_url), rmail ? JSON.stringify(rmail.body).slice(0, 260) : "nic")
await both("update s běžným tokenem → 401", (s) => call(s.base, "POST", "/auth/customer/emailpass/update", { token: s.token, body: { password: "nove-heslo-1" }, pk: false }))

// Token obnovy z Rustu (poslední e-mail) → nové heslo přes MEDUSU; token z Medusy (z jejího
// záznamu notifikace) → nové heslo přes RUST. Tím se ověří i zaměnitelnost tokenů obnovy.
const lastReset = mails.filter((m) => m.body?.template === "password-reset" && m.body?.to === who.B.email).at(-1)
const rustResetToken = new URL(lastReset.body.data.reset_url).searchParams.get("token")
r = await call(A, "POST", "/auth/customer/emailpass/update", { token: rustResetToken, body: { password: "nove-heslo-b" }, pk: false })
check("token obnovy z Rustu → Medusa /update", r.status === 200 && r.body.success === true, `${r.status} ${JSON.stringify(r.body)}`)
r = await call(A, "POST", "/auth/customer/emailpass/update", { token: rustResetToken, body: { password: "znovu" }, pk: false })
check("týž token podruhé → 401 (jednorázový)", r.status === 401, `${r.status}`)
r = await call(B, "POST", "/auth/customer/emailpass", { body: { email: who.B.email, password: "nove-heslo-b" }, pk: false })
check("Rust přihlásí novým heslem (hash z Medusy)", r.status === 200 && !!r.body.token, `${r.status}`)
who.B.token = r.body.token
{
  // Medusa e-mail neodešle (bez Resendu), ale notifikaci i s odkazem uloží — admin API ji vrátí.
  // Subscriber běží po odpovědi — chvíli počkat.
  let note = null
  for (let i = 0; i < 50 && !note; i++) {
    const notes = await (await fetch(`${A}/admin/notifications?fields=id,to,template,data,created_at&order=-created_at&limit=50&channel=email`, {
      headers: { authorization: `Bearer ${admin}` },
    })).json()
    note = (notes.notifications ?? []).find((n) => n.template === "password-reset" && n.to === who.A.email)
    if (!note) await new Promise((r) => setTimeout(r, 200))
  }
  const medusaToken = note ? new URL(note.data.reset_url).searchParams.get("token") : null
  if (medusaToken) {
    r = await call(B, "POST", "/auth/customer/emailpass/update", { token: medusaToken, body: { password: "nove-heslo-a" }, pk: false })
    check("token obnovy z Medusy → Rust /update", r.status === 200 && r.body.success === true, `${r.status} ${JSON.stringify(r.body)}`)
    r = await call(A, "POST", "/auth/customer/emailpass", { body: { email: who.A.email, password: "nove-heslo-a" }, pk: false })
    check("Medusa přihlásí novým heslem (hash z Rustu)", r.status === 200 && !!r.body.token, `${r.status}`)
    who.A.token = r.body.token
  } else check("token obnovy z Medusy nalezen v notifikacích", false)
}
await new Promise((r) => setTimeout(r, 500)) // ověření e-mailu po novém hesle běží na pozadí
await both("GET /me po obnově hesla (e-mail ověřený)", (s) => call(s.base, "GET", "/store/customers/me?fields=id,metadata", { token: s.token }))

// Změna hesla v účtu. Medusa staré heslo neověřuje (viz store/account.rs) — Rust ano.
// (V Meduse to jde přes token obnovy: spotřebuje strop obnovy a dočasně ztiší e-maily obnovy.)
who.A.pass = "nove-heslo-a", who.B.pass = "nove-heslo-b"
r = await call(A, "POST", "/store/customers/me/password", { token: who.A.token, body: { old_password: "spatne", new_password: "jine-heslo-1" } })
const r2 = await call(B, "POST", "/store/customers/me/password", { token: who.B.token, body: { old_password: "spatne", new_password: "jine-heslo-1" } })
check("me/password se špatným starým heslem: Medusa projde (chyba Medusy), Rust 400", r2.status === 400 && r2.body.message === "Staré heslo není správné",
  `A ${r.status} ${JSON.stringify(r.body)} | B ${r2.status} ${JSON.stringify(r2.body)}`)
if (r.status === 200) who.A.pass = "jine-heslo-1"
await both("me/password bez polí → 400", (s) => call(s.base, "POST", "/store/customers/me/password", { token: s.token, body: {} }))
await both("me/password správně", (s) => call(s.base, "POST", "/store/customers/me/password", { token: s.token, body: { old_password: s.pass, new_password: "heslo-2" } }))
await both("login heslem po změně", (s) => call(s.base, "POST", "/auth/customer/emailpass", { body: { email: s.email, password: "heslo-2" }, pk: false }))
await both("login starým heslem → 401", (s) => call(s.base, "POST", "/auth/customer/emailpass", { body: { email: s.email, password: "nove-heslo-b" }, pk: false }))

// ── křížem: token jednoho backendu na druhém ─────────────────────────────────────────
console.log("\nKřížem")
const tA = (await call(A, "POST", "/auth/customer/emailpass", { body: { email: who.A.email, password: "heslo-2" }, pk: false })).body.token
const tB = (await call(B, "POST", "/auth/customer/emailpass", { body: { email: who.B.email, password: "heslo-2" }, pk: false })).body.token
if (!tA || !tB) {
  console.log("Přihlášení pro křížový test selhalo — konec.")
  process.exit(1)
}
check("token z Medusy a z Rustu: stejné nároky", JSON.stringify(norm(claims(tA))) === JSON.stringify(norm(claims(tB))), JSON.stringify(norm(claims(tB))))
r = await call(B, "GET", "/store/customers/me?fields=id,email", { token: tA })
check("token z Medusy → Rust GET /me", r.status === 200 && r.body.customer?.id === who.A.id && r.engine === "rust", `${r.status} ${r.engine}`)
r = await call(A, "GET", "/store/customers/me?fields=id,email", { token: tB })
check("token z Rustu → Medusa GET /me", r.status === 200 && r.body.customer?.id === who.B.id, `${r.status}`)
r = await call(A, "POST", "/auth/token/refresh", { token: tB, pk: false })
check("token z Rustu → Medusa refresh", r.status === 200 && claims(r.body.token).actor_id === who.B.id)
r = await call(B, "POST", "/auth/token/refresh", { token: tA, pk: false })
check("token z Medusy → Rust refresh", r.status === 200 && claims(r.body.token).actor_id === who.A.id && r.engine === "rust")
r = await call(A, "POST", "/store/customers/me/addresses", { token: tB, body: { first_name: "Křížem", city: "Ostrava" } })
check("token z Rustu → Medusa zápis adresy", r.status === 200 && r.body.customer.addresses.some((x) => x.first_name === "Křížem"))
r = await call(A, "POST", "/auth/session", { token: tA, pk: false })
const medusaCookie = cookieOf(r)
r = await call(B, "GET", "/store/customers/me?fields=id", { cookie: medusaCookie })
// Záměrně (fwd-store): Rust session z Medusy nepřijímá a nepřeposílá — 401.
check("session cookie z Medusy na Rustu → 401 (záměrně)", r.status === 401 && r.engine === "rust", `${r.status} ${r.engine}`)
r = await call(B, "POST", "/auth/session", { token: tB, pk: false })
r = await call(A, "GET", "/store/customers/me?fields=id", { cookie: cookieOf(r) })
check("session cookie z Rustu na Meduse → 401 (session v paměti procesu)", r.status === 401, `${r.status}`)

// ── úklid ────────────────────────────────────────────────────────────────────────────
mock.close()
console.log(`\n${same}/${total} v pořádku${fails.length ? `\nNesedí: ${fails.join(" | ")}` : ""}`)
if (!KEEP) {
  const list = await (await fetch(`${A}/admin/customers?q=rs-&limit=200&fields=id,email`, { headers: { authorization: `Bearer ${admin}` } })).json()
  let n = 0
  for (const c of list.customers ?? []) {
    if (!/^rs-(test|explore)/.test(c.email ?? "")) continue
    const d = await fetch(`${A}/admin/customers/${c.id}`, { method: "DELETE", headers: { authorization: `Bearer ${admin}` } })
    if (d.ok) n++
  }
  console.log(`Úklid: měkce smazáno ${n} testovacích zákazníků (admin API). Přihlašovací identity zůstávají.`)
}
process.exit(fails.length ? 1 : 0)
