// Objednávky zákazníka (díl 7): Medusa (A) a Rust (B) nad stejnou databází, stejné požadavky.
//
//   node backend-rs/tools/orders-check.mjs                 # A=:9000, B=:9304
//   node backend-rs/tools/orders-check.mjs --fresh         # nové testovací objednávky (orders-fixtures.mjs)
//   node backend-rs/tools/orders-check.mjs --only=retrieve # jen skupiny, jejichž název obsahuje text
//
// Testovací objednávky zakládá `orders-fixtures.mjs` přes Store API Medusy (stav v
// backend-rs/target/orders-fixtures.json). Srovnává se stav + tělo po normalizaci (klíče
// seřazené, vnořená pole seřazená); `x-engine` u B musí být `rust`, kde to Rust umí.
// Navíc kontroly přístupu: cizí objednávka / cizí token → odmítnuto na obou stranách.

import { adminToken, loadFixtures, loginTokens, publishableKey } from "./orders-fixtures.mjs"

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || "").split("=").slice(1).join("=") || d
const A = arg("a", "http://localhost:9000")
const B = arg("b", "http://localhost:9304")
const ONLY = arg("only", "")
const VERBOSE = process.argv.includes("--verbose")

const st = await loadFixtures({ fresh: process.argv.includes("--fresh") })
const tok = await loginTokens(st)
const PK = await publishableKey(await adminToken())
const O = st.orders
const C = st.courses ?? {}

const call = async (base, method, p, { body, token, pk = true, headers = {} } = {}) => {
  const h = { ...headers }
  if (body !== undefined) h["content-type"] = "application/json"
  if (pk) h["x-publishable-api-key"] = PK
  if (token) h.authorization = `Bearer ${token}`
  const r = await fetch(base + p, { method, headers: h, redirect: "manual", body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await r.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: r.status, engine: r.headers.get("x-engine") ?? "medusa", body: r.status >= 300 && r.status < 400 ? { location: r.headers.get("location") } : json }
}

const norm = (v, top = true) => {
  if (Array.isArray(v)) {
    const a = v.map((x) => norm(x, false))
    // pořadí vnořených vztahů Medusa negarantuje; pořadí seznamu objednávek ano
    return top ? a : a.sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))
  }
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k], k === "orders")]))
  // podepsané odkazy soukromých dokladů: čas a podpis se liší, zbytek ne
  if (typeof v === "string" && v.includes("X-Amz-Signature=")) {
    presigned.push(v)
    return v.replace(/X-Amz-Date=\d{8}T\d{6}Z/, "X-Amz-Date=<čas>").replace(/X-Amz-Credential=[^&]+/, "X-Amz-Credential=<klíč>").replace(/X-Amz-Signature=[0-9a-f]{64}/, "X-Amz-Signature=<podpis>")
  }
  return v
}
const presigned = []

let same = 0
let total = 0
const fails = []
const groups = {}
const diffPath = (a, b, p = "") => {
  if (JSON.stringify(a) === JSON.stringify(b)) return null
  if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const d = diffPath(a[k], b[k], `${p}.${k}`)
      if (d) return d
    }
  }
  return `${p}: A=${JSON.stringify(a)?.slice(0, 160)} B=${JSON.stringify(b)?.slice(0, 160)}`
}
const compare = (group, label, a, b, { engine = "rust" } = {}) => {
  total++
  groups[group] ??= { same: 0, total: 0 }
  groups[group].total++
  const na = norm(a.body)
  const nb = norm(b.body)
  const eq = a.status === b.status && JSON.stringify(na) === JSON.stringify(nb)
  const engOk = !engine || b.engine === engine
  if (eq && engOk) {
    same++
    groups[group].same++
  } else fails.push(`${group}: ${label}`)
  console.log(`${eq && engOk ? "✓" : "✗"} ${`[${group}] ${label}`.padEnd(78)} A ${a.status} | B ${b.status} ${b.engine}`)
  if (!eq) console.log(`    ${diffPath(na, nb)}`)
  else if (!engOk) console.log(`    B vyřídil ${b.engine}, čekám ${engine}`)
}
const check = (group, label, ok, detail = "") => {
  total++
  groups[group] ??= { same: 0, total: 0 }
  groups[group].total++
  if (ok) {
    same++
    groups[group].same++
  } else fails.push(`${group}: ${label}`)
  console.log(`${ok ? "✓" : "✗"} [${group}] ${label}${detail ? `  (${detail})` : ""}`)
}
const both = async (group, label, method, p, opts = {}, cmp = {}) => {
  if (ONLY && !group.includes(ONLY)) return [null, null]
  const [a, b] = await Promise.all([call(A, method, p, opts), call(B, method, p, opts)])
  compare(group, label, a, b, cmp)
  if (VERBOSE) console.log(JSON.stringify(b.body).slice(0, 600))
  return [a, b]
}

console.log(`A=${A}  B=${B}  objednávky: ${Object.keys(O).join(", ")}\n`)

// ── GET /store/orders/:id ───────────────────────────────────────────────────────────────
const SF_RETRIEVE = "*payment_collections.payments,*items,*items.metadata,*items.variant,*items.product"
const owner = { customerA: "a", madeToOrderA: "a", voucherB: "b" }
const enc = encodeURIComponent
for (const [name, id] of Object.entries(O)) {
  const token = tok[owner[name]]
  await both("retrieve", `${name}: výchozí pole`, "GET", `/store/orders/${id}`)
  await both("retrieve", `${name}: pole obchodu (lib/data/orders.ts)`, "GET", `/store/orders/${id}?fields=${enc(SF_RETRIEVE)}`, { token })
  for (const f of [
    "id,email",
    "id,total",
    "+metadata",
    "id,*items",
    "*items",
    "-items",
    "id,*shipping_methods",
    "id,*fulfillments",
    "items.title,items.unit_price,items.metadata",
    "items.title,items.detail.quantity",
    "id,*items.variant",
    "id,summary,total",
    "id,*shipping_address,*billing_address",
    "id,customer_id,sales_channel_id,locale,no_notification,canceled_at",
    "id,*credit_lines",
    "foo",
    "",
  ]) {
    await both("retrieve", `${name}: fields=${f}`, "GET", `/store/orders/${id}?fields=${enc(f)}`)
  }
}
await both("retrieve", "neexistující objednávka → 404", "GET", "/store/orders/order_neexistuje")
await both("retrieve", "neznámý parametr → 400", "GET", `/store/orders/${O.guest}?bogus=1`)
await both("retrieve", "bez publishable klíče → 400", "GET", `/store/orders/${O.guest}`, { pk: false })
await both("retrieve", "items.quantity bez detailu", "GET", `/store/orders/${O.guest}?fields=${enc("items.title,items.quantity")}`, {}, { engine: "rust" })
{ // Záměrně (rozhodnutí 7. 12.: jen tvary, které obchod posílá): Rust 400 místo přeposlání.
  const r = await call(B, "GET", `/store/orders/${O.guest}?fields=${enc("id,*customer")}`, {})
  check("retrieve", "fields s cizím vztahem → Rust 400 (záměrně)", r.status === 400 && r.engine === "rust", `${r.status} ${r.engine}`)
}

// ── GET /store/orders ───────────────────────────────────────────────────────────────────
const SF_LIST = "*items,+items.metadata,*items.variant,*items.product"
for (const who of ["a", "b"]) {
  const token = tok[who]
  await both("list", `${who}: výchozí`, "GET", "/store/orders", { token })
  await both("list", `${who}: obchod (limit, offset, order, fields)`, "GET", `/store/orders?limit=10&offset=0&order=-created_at&fields=${enc(SF_LIST)}`, { token })
  await both("list", `${who}: limit=1 offset=1`, "GET", "/store/orders?limit=1&offset=1&order=created_at", { token })
  await both("list", `${who}: fields=id,display_id`, "GET", "/store/orders?fields=id,display_id", { token })
  await both("list", `${who}: fields=*payment_collections`, "GET", `/store/orders?fields=${enc("id,*payment_collections")}`, { token })
  await both("list", `${who}: fields=*fulfillments`, "GET", `/store/orders?fields=${enc("id,*fulfillments")}`, { token })
  await both("list", `${who}: status=pending`, "GET", "/store/orders?status=pending&fields=id", { token })
  await both("list", `${who}: status[]=completed`, "GET", "/store/orders?status[]=completed&fields=id", { token })
}
await both("list", "id= cizí objednávky (B) s tokenem A → prázdné", "GET", `/store/orders?id=${O.voucherB}&fields=id`, { token: tok.a })
await both("list", "id[]= vlastní", "GET", `/store/orders?id[]=${O.customerA}&id[]=${O.voucherB}&fields=id`, { token: tok.a })
await both("list", "bez přihlášení → 401", "GET", "/store/orders")
await both("list", "neznámý parametr → 400", "GET", "/store/orders?q=x", { token: tok.a })
await both("list", "limit=abc → 400", "GET", "/store/orders?limit=abc", { token: tok.a })
{ // Záměrně (jen tvary, které obchod posílá): Rust 400 místo přeposlání.
  const r = await call(B, "GET", "/store/orders?$or[0][status]=pending&fields=id", { token: tok.a })
  check("list", "$or → Rust 400 (záměrně)", r.status === 400 && r.engine === "rust", `${r.status} ${r.engine}`)
}
if (!ONLY || "list".includes(ONLY)) {
  const ra = await call(B, "GET", "/store/orders?fields=id,customer_id", { token: tok.a })
  const mine = new Set([O.customerA, O.madeToOrderA].filter(Boolean))
  check("access", "seznam A obsahuje jen objednávky A", ra.body.orders?.every((o) => mine.has(o.id)) && ra.body.orders.length === mine.size)
  const rb = await call(B, "GET", "/store/orders?fields=id", { token: tok.b })
  check("access", "seznam B obsahuje jen objednávky B", rb.body.orders?.every((o) => o.id === O.voucherB))
}

// ── vlastní routy nad objednávkou (token / vlastník) ───────────────────────────────────
const orderToken = {}
for (const [name, id] of Object.entries(O)) {
  const [a] = await both("self-service", `${name}: token`, "GET", `/store/orders/${id}/self-service`)
  orderToken[name] = a?.body?.token
}
await both("self-service", "neexistující objednávka → 404", "GET", "/store/orders/order_neexistuje/self-service")
const other = { a: "b", b: "a" }
for (const [name, id] of Object.entries(O)) {
  const t = orderToken[name]
  await both("guest-refund", `${name}: platný token`, "GET", `/store/orders/${id}/guest-refund?token=${t}`)
  await both("progress", `${name}: token`, "GET", `/store/orders/${id}/progress?token=${t}`)
  await both("progress", `${name}: bez přihlášení → 401`, "GET", `/store/orders/${id}/progress`)
  await both("progress", `${name}: cizí token (jiné objednávky) → 401`, "GET", `/store/orders/${id}/progress?token=${orderToken.guest === t ? orderToken.customerA : orderToken.guest}`)
  if (owner[name]) {
    await both("progress", `${name}: vlastník přihlášený`, "GET", `/store/orders/${id}/progress`, { token: tok[owner[name]] })
    await both("progress", `${name}: jiný zákazník → 404`, "GET", `/store/orders/${id}/progress`, { token: tok[other[owner[name]]] })
  } else {
    await both("progress", `${name}: přihlášený cizí zákazník (host. objednávka) → 404`, "GET", `/store/orders/${id}/progress`, { token: tok.a })
  }
}
await both("guest-refund", "bez tokenu → 401", "GET", `/store/orders/${O.guest}/guest-refund`)
await both("guest-refund", "token jiné objednávky → 401", "GET", `/store/orders/${O.guest}/guest-refund?token=${orderToken.customerA}`)
await both("guest-refund", "dvojitý token → 401", "GET", `/store/orders/${O.guest}/guest-refund?token=${orderToken.guest}&token=${orderToken.guest}`)
await both("guest-refund", "přihlášený vlastník bez tokenu → 401", "GET", `/store/orders/${O.customerA}/guest-refund`, { token: tok.a })
await both("progress", "neexistující objednávka s přihlášením → 404", "GET", "/store/orders/order_neexistuje/progress", { token: tok.a })

// ── deník zakázky ──────────────────────────────────────────────────────────────────────
if (O.madeToOrderA) {
  const [a] = await both("notes", "zakázka A: deník", "GET", `/store/made-to-order/${O.madeToOrderA}/notes`)
  const pid = a?.body?.production_order_id
  await both("notes", "zakázka A: production_order_id", "GET", `/store/made-to-order/${O.madeToOrderA}/notes?production_order_id=${pid}`)
  await both("notes", "zakázka A: cizí production_order_id → 404", "GET", `/store/made-to-order/${O.madeToOrderA}/notes?production_order_id=neexistuje`)
  if (a && !ONLY) check("notes", "skrytý zápis majitelky není vidět", !JSON.stringify(a.body).includes("Interní poznámka"))
}
for (const [name, id] of Object.entries(O)) {
  // Stav zakázek (`buildCommissionViews`) i náhled zrušení vyřizuje Rust (díly claims, returns).
  await both("made-to-order", `${name}: balance`, "GET", `/store/made-to-order/${id}/balance`, {}, { engine: "rust" })
  await both("made-to-order", `${name}: cancellation s tokenem`, "GET", `/store/made-to-order/${id}/cancellation?token=${orderToken[name]}`, {}, { engine: "rust" })
  await both("made-to-order", `${name}: cancellation bez přihlášení → 401`, "GET", `/store/made-to-order/${id}/cancellation`)
  if (owner[name]) {
    await both("made-to-order", `${name}: cancellation vlastník`, "GET", `/store/made-to-order/${id}/cancellation`, { token: tok[owner[name]] }, { engine: "rust" })
    await both("made-to-order", `${name}: cancellation cizí zákazník → 404`, "GET", `/store/made-to-order/${id}/cancellation`, { token: tok[other[owner[name]]] })
  } else {
    await both("made-to-order", `${name}: cancellation přihlášený cizí → 404`, "GET", `/store/made-to-order/${id}/cancellation`, { token: tok.b })
  }
}
await both("made-to-order", "cancellation token jiné objednávky → 401", "GET", `/store/made-to-order/${O.guest}/cancellation?token=${orderToken.customerA}`)
await both("made-to-order", "balance neexistující objednávky", "GET", "/store/made-to-order/order_neexistuje/balance")
await both("notes", "běžná objednávka (bez zakázky) → 404", "GET", `/store/made-to-order/${O.guest}/notes`)
await both("notes", "neexistující objednávka → 404", "GET", "/store/made-to-order/order_neexistuje/notes")

// ── kurzy ──────────────────────────────────────────────────────────────────────────────
// Token rezervace = HMAC jako lib/course-reservation-link.ts (tajemství z backend/.env).
const crypto = await import("node:crypto")
const fs = await import("node:fs")
const envText = fs.readFileSync(new URL("../../backend/.env", import.meta.url), "utf8")
const envOf = (k) => (envText.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1]?.trim().replace(/^"(.*)"$/, "$1")
const SECRET = envOf("JWT_SECRET") || envOf("COOKIE_SECRET")
const courseToken = (id) => crypto.createHmac("sha256", SECRET).update(`course-reservation:${id}`).digest("hex").slice(0, 32)
await both("courses", "termíny", "GET", "/store/courses/terms")
if (C.term) {
  for (const q of ["party_size=1", "party_size=2", "party_size=3&children=1", "party_size=2&children=5", "party_size=2.7", "party_size=0", "party_size=abc", "party_size=101", "", "party_size=1&party_size=2", "party_size=2&children=abc"]) {
    await both("courses", `cena: ${q || "(nic)"}`, "GET", `/store/courses/terms/${C.term}/quote?${q}`)
  }
}
await both("courses", "cena: neexistující termín → 404", "GET", "/store/courses/terms/neexistuje/quote?party_size=1")
for (const [name, id] of Object.entries({ A: C.reservationA, host: C.reservationGuest, hostA: st.extras?.reservationGuestWithAEmail }).filter(([, v]) => v)) {
  await both("courses", `rezervace ${name}: token`, "GET", `/store/courses/reservations/${id}?token=${courseToken(id)}`)
  await both("courses", `rezervace ${name}: špatný token → 404`, "GET", `/store/courses/reservations/${id}?token=${courseToken("jina")}`)
  await both("courses", `rezervace ${name}: bez tokenu → 404`, "GET", `/store/courses/reservations/${id}`)
}
await both("courses", "moje rezervace: bez přihlášení → 401", "GET", "/store/customers/me/course-reservations")
await both("courses", "moje rezervace: B", "GET", "/store/customers/me/course-reservations", { token: tok.b })
if (!ONLY || "courses".includes(ONLY)) {
  // Záměrný rozdíl: rezervace hosta s e-mailem neověřeného účtu A (viz courses.rs).
  const [a, b] = await Promise.all([A, B].map((base) => call(base, "GET", "/store/customers/me/course-reservations", { token: tok.a })))
  const hostA = st.extras?.reservationGuestWithAEmail
  const ids = (r) => (r.body.reservations ?? []).map((x) => x.id)
  check("courses", "moje rezervace A: Medusa přidá i cizí rezervaci hosta s e-mailem neověřeného účtu", ids(a).includes(hostA), "díra v Meduse")
  check("courses", "moje rezervace A: Rust ji nepřidá (e-mail neověřen), vlastní ano", !ids(b).includes(hostA) && ids(b).includes(C.reservationA) && b.engine === "rust")
  const strip = (r) => ({ ...r.body, reservations: (r.body.reservations ?? []).filter((x) => x.id !== hostA) })
  compare("courses", "moje rezervace A: zbytek shodný", { status: a.status, body: strip(a) }, { status: b.status, engine: b.engine, body: strip(b) })
}

// ── co zůstává Meduse: přes Rust projde beze změny (jen bezpečné požadavky) ────────────
const M = { engine: "medusa" }
// Zápisy, které od dílu „zápisy objednávek“ vyřizuje Rust (stavy hlídá order-writes-check).
const R = { engine: "rust" }
await both("rust-writes", "documents (token)", "GET", `/store/orders/${O.guest}/documents?token=${orderToken.guest}`, {}, R)
await both("rust-writes", "documents cizí zákazník → 404", "GET", `/store/orders/${O.customerA}/documents`, { token: tok.b }, R)
await both("rust-writes", "claims GET (token)", "GET", `/store/orders/${O.guest}/claims?token=${orderToken.guest}`, {}, R)
await both("rust-writes", "claims GET bez tokenu → 401", "GET", `/store/orders/${O.guest}/claims`, {}, R)
await both("rust-writes", "guest-edit GET (token)", "GET", `/store/orders/${O.customerA}/guest-edit?token=${orderToken.customerA}`, {}, R)
await both("rust-writes", "guest-edit/catalog (token)", "GET", `/store/orders/${O.customerA}/guest-edit/catalog?token=${orderToken.customerA}`, {}, R)
await both("rust-writes", "edit GET vlastník", "GET", `/store/orders/${O.customerA}/edit`, { token: tok.a }, R)
await both("rust-writes", "edit GET cizí zákazník → 404", "GET", `/store/orders/${O.customerA}/edit`, { token: tok.b }, R)
await both("proxy", "balance zakázky (už Rust)", "GET", `/store/made-to-order/${O.madeToOrderA}/balance`, {}, { engine: "rust" })
await both("rust-writes", "request-tweak bez přihlášení → 401", "POST", `/store/orders/${O.madeToOrderA}/request-tweak`, { body: { message: "x" } }, R)
await both("rust-writes", "request-tweak krátká zpráva → 400", "POST", `/store/orders/${O.madeToOrderA}/request-tweak`, { body: { message: "x" }, token: tok.a }, R)
await both("rust-writes", "claims POST bez tokenu → 400/401", "POST", `/store/orders/${O.guest}/claims`, { body: { kind: "reklamace" } }, R)
await both("proxy", "guest-refund POST bez tokenu", "POST", `/store/orders/${O.guest}/guest-refund`, { body: {} }, M)
await both("rust-writes", "delivery POST bez tokenu", "POST", `/store/orders/${O.guest}/delivery`, { body: {} }, R)
await both("rust-writes", "withdrawals POST prázdné → 400", "POST", "/store/withdrawals", { body: {} }, R)
await both("rust-writes", "return-requests POST prázdné → 400", "POST", "/store/return-requests", { body: {} }, R)
await both("rust-writes", "courses waitlist POST prázdné → 400", "POST", "/store/courses/waitlist", { body: {} }, R)
await both("rust-writes", "kurz: zrušení bez tokenu", "POST", `/store/courses/reservations/${C.reservationGuest}/cancel`, { body: {} }, R)
await both("proxy", "pay-balance mimo /store (špatný token)", "GET", `/made-to-order/${O.madeToOrderA}/pay-balance?token=spatny`, { pk: false }, { engine: "rust" })

// ── podepsané odkazy soukromých dokladů (Rust podepisuje sám) ─────────────────────────
if (!ONLY || "private-files".includes(ONLY)) {
  const r = await call(B, "GET", `/store/orders/${O.guest}?fields=id,metadata`)
  const url = JSON.stringify(r.body).match(/"(https?:[^"]*X-Amz-Signature=[0-9a-f]{64})"/)?.[1]
  if (url) {
    const ok = await fetch(url)
    const bad = await fetch(url.replace(/X-Amz-Signature=./, "X-Amz-Signature=0"))
    check("private-files", "odkaz podepsaný Rustem se stáhne z R2, pozměněný ne", ok.status === 200 && bad.status === 403, `${ok.status}/${bad.status}`)
  } else check("private-files", "odpověď Rustu nese podepsaný odkaz", false)
}

// ── souhrn ──────────────────────────────────────────────────────────────────────────────
console.log("\nSkupiny:")
for (const [g, r] of Object.entries(groups)) console.log(`  ${g.padEnd(24)} ${r.same}/${r.total}`)
console.log(`\nShoda ${same}/${total}`)
if (fails.length) {
  console.log("Neshody:")
  for (const f of fails) console.log("  " + f)
}
process.exit(fails.length ? 1 : 0)
