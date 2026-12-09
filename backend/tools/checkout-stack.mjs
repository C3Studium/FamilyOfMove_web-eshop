// Srovnávací prostředí pokladny: mock služeb + vlastní Medusa nad kopií databáze.
//
//   node backend-rs/tools/checkout-db.mjs        # jednou: eshop → eshop_checkout
//   node backend-rs/tools/checkout-stack.mjs     # mock :9319 + Medusa :9318 (popředí, Ctrl+C)
//   node backend-rs/tools/checkout-stack.mjs --mock-only
//
// Rust pro srovnání: ENGINE_PORT=9308 ENGINE_WRITE=1 DATABASE_URL=…/eshop_checkout
// MEDUSA_URL=http://localhost:9318 + proměnné z `rustEnv` níž (vypíše je start).
//
// Medusa běží z `backend/` (junction `node_modules` na hlavní strom), `MEDUSA_WORKER_MODE=server`
// (žádné joby; subscribery s lokální sběrnicí běží), bez adminu, `NODE_OPTIONS=--require
// jobs-check/guard.cjs` — každé volání ven (ComGate, iDoklad, ČP…) skončí na mocku jako
// `/ext/<host>/<cesta>`. Nic skutečného se nevolá.
//
// Mock:
//   POST /api/internal/email/send           e-mail (zapíše, odpoví „sent“)
//   POST /api/internal/pdf/render           PDF dokladu — vykreslí STEJNÝ kód jako storefront
//                                           (`pdf-render.mjs` → storefront/src/lib/pdf/render.ts)
//   HEAD /ext/…                             200 application/pdf (přílohy e-mailů „ke stažení“)
//   /ext/payments.comgate.cz/v2.0/…         ComGate se stavem: založení, stav, zrušení
//   POST /__mock/reset                      smaže záznam volání
//   GET  /__mock/calls                      záznam volání
//   POST /__mock/comgate/<transId>          {status, price, curr, refId} — co ComGate „řekne“
//   POST /__mock/replies                    [{route, status, body}] — pevné odpovědi navíc
//   /ext/napi.cp.mock/restservices/…        nAPI České pošty (díl „carriers“): ověří podpis
//                                           (záznam volání nese `sig`), podání vrátí čísla
//                                           zásilek a PDF štítku (stránka na balík); odmítnutí
//                                           řídí hmotnost hlavního kusu (13.13 / 14.14 / 15.15 / 16.16)
//   POST /ext/www.zasilkovna.cz/api/rest    Zásilkovna (XML): createPacket / cancelPacket
//
// `--carriers`: Medusa dostane všech šest BALIKOVNA_API_* a PACKETA_API_KEY (vymyšlené, ČP přes
// pojistku na mock); proměnné pro Rust vypíše start (`carrierRustEnv`). Nic skutečného se nevolá.
import crypto from "node:crypto"
import http from "node:http"
import { createRequire } from "node:module"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const rsRoot = path.resolve(here, "..")
const backend = path.resolve(rsRoot, "../backend")
const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d
const MOCK_PORT = Number(arg("mock-port", "9319"))
const MEDUSA_PORT = Number(arg("medusa-port", "9318"))
const DB = arg("db", "postgres://eshop:eshop-local@127.0.0.1:55432/eshop_checkout")
const MOCK = `http://127.0.0.1:${MOCK_PORT}`
const CARRIERS = process.argv.includes("--carriers")

export const sharedEnv = {
  DATABASE_URL: DB,
  STOREFRONT_INTERNAL_URL: MOCK,
  STOREFRONT_PUBLIC_URL: "https://obchod.test",
  SERVICE_PAIR_SECRET: "pair-check",
  BACKEND_PUBLIC_URL: "https://admin.obchod.test",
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
  SEGMENT_WRITE_KEY: "",
  // Sledování zásilek: simulace stavů ve widgetu (scénáře fulfil).
  CP_TRACKING_SIMULATE: "1",
}

// ── dopravci (díl „carriers“) ───────────────────────────────────────────────────
/** Vymyšlený host nAPI — Medusa ho přes guard.cjs pošle na mock, nikdy ven. */
export const CP_HOST = "napi.cp.mock"
export const carrierEnv = {
  BALIKOVNA_API_TOKEN: "mock-cp-token",
  BALIKOVNA_API_SECRET: "mock-cp-secret",
  BALIKOVNA_API_CUSTOMER_ID: "M00001",
  BALIKOVNA_API_POST_CODE: "10000",
  BALIKOVNA_API_CONTRACT_NUMBER: "1234567890",
  BALIKOVNA_API_LOCATION_NUMBER: "1",
  PACKETA_API_KEY: "mock-packeta-heslo",
}
export const carrierMedusaEnv = { ...carrierEnv, BALIKOVNA_API_URL: `https://${CP_HOST}/restservices/ZSKService/v1/` }
export const carrierRustEnv = {
  ...carrierEnv,
  BALIKOVNA_API_URL: `${MOCK}/ext/${CP_HOST}/restservices/ZSKService/v1/`,
  PACKETA_API_URL: `${MOCK}/ext/www.zasilkovna.cz/api/rest`,
}

let cpSeq = 0
let zSeq = 0
const zPackets = new Map()

/** Podpis nAPI (`CP-HMAC-SHA256`) — „ok“, nebo co nesedí. */
export const cpSignature = (headers, body) => {
  const hash = crypto.createHash("sha256").update(body, "utf8").digest("hex")
  const m = /^CP-HMAC-SHA256 nonce="([^"]+)" signature="([^"]+)"$/.exec(headers.authorization ?? "")
  if (!m) return "bez podpisu"
  if (headers["api-token"] !== carrierEnv.BALIKOVNA_API_TOKEN) return "špatný token"
  if (headers["authorization-content-sha256"] !== hash) return "špatný hash těla"
  const ts = headers["authorization-timestamp"] ?? ""
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return "špatný čas"
  const sig = crypto.createHmac("sha256", carrierEnv.BALIKOVNA_API_SECRET).update(`${hash};${ts};${m[1]}`, "utf8").digest("base64")
  if (sig !== m[2]) return "špatný podpis"
  if (headers["content-type"] !== "application/json;charset=UTF-8") return `content-type ${headers["content-type"]}`
  return "ok"
}

// PDF štítku jako od ČP: jedno PDF, stránka na balík („1/2“, „2/2“). Pevná data → stejné bajty.
const pdfLib = () => createRequire(path.join(backend, "package.json"))("pdf-lib")
export const cpLabelPdf = async (codes) => {
  const { PDFDocument, StandardFonts } = pdfLib()
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  codes.forEach((code, i) => {
    const page = doc.addPage([283, 425])
    page.drawText(`Ceska posta ${code}`, { x: 20, y: 380, size: 14, font })
    page.drawText(`${i + 1}/${codes.length}`, { x: 20, y: 350, size: 24, font })
  })
  const fixed = new Date("2026-12-01T00:00:00Z")
  doc.setCreationDate(fixed)
  doc.setModificationDate(fixed)
  return Buffer.from(await doc.save()).toString("base64")
}

const cpBase = `/ext/${CP_HOST}/restservices/ZSKService/v1`
export const cpRoute = async (method, p, body) => {
  if (!p.startsWith(cpBase)) return null
  const rest = p.slice(cpBase.length)
  if (method === "POST" && rest === "/parcelService") {
    const b = JSON.parse(body || "{}")
    const params = b.parcelServiceData?.parcelParams ?? {}
    const weight = String(params.weight ?? "")
    const st = (responseCode, responseText) => ({ responseCode, responseText })
    // Odmítnutí s 200 (rozhoduje `responseCode`), HTTP 400, přijato bez čísla, odmítnutí bez detailu.
    if (weight === "13.13")
      return [200, { responseHeader: { resultHeader: st(19, "BATCH_INVALID"), resultParcelData: [{ parcelCode: "", parcelStateResponse: [st(261, "MISSING_SIZE_CATEGORY"), st(408, "INFO_ADDRESS_WAS_MODIFIED")] }] } }]
    if (weight === "14.14") return [400, { errors: [{ code: "400", status: "BAD_REQUEST", message: "Request body is not allowed by the schema" }] }]
    if (weight === "15.15") return [200, { responseHeader: { resultHeader: st(1, "OK"), resultParcelData: [{ parcelCode: "", parcelStateResponse: [st(1, "OK")] }] } }]
    if (weight === "16.16") return [200, { responseHeader: { resultHeader: st(19, "BATCH_INVALID") } }]
    const n = Math.max(1, Number(params.quantityParcel) || 1)
    const prefix = String(params.prefixParcelCode ?? "DR")
    const codes = Array.from({ length: n }, () => `${prefix}${String(++cpSeq).padStart(9, "0")}U`)
    return [200, {
      responseHeader: {
        resultHeader: st(1, "OK"),
        resultParcelData: codes.map((parcelCode, i) => ({ recordNumber: String(i + 1), parcelCode, parcelStateResponse: [st(1, "OK"), st(408, "INFO_ADDRESS_WAS_MODIFIED")] })),
      },
      responsePrintParams: { file: await cpLabelPdf(codes) },
    }]
  }
  if (method === "GET" && rest.startsWith("/parcelStatuses/current/idParcel/")) return [404, {}]
  return [404, { errors: [{ message: "mock nAPI: neznámá cesta" }] }]
}

// Zásilkovna (REST/XML): výdejna 9999 = odmítnuté podání, 8888 = zásilka, kterou nejde stornovat.
export const zasilkovnaRoute = (method, p, body) => {
  if (method !== "POST" || p !== "/ext/www.zasilkovna.cz/api/rest") return null
  const tag = (t) => new RegExp(`<${t}>([^<]*)</${t}>`).exec(body)?.[1]
  const xml = (inner) => `<?xml version="1.0" encoding="utf-8"?>\n<response>${inner}</response>`
  if (tag("apiPassword") !== carrierEnv.PACKETA_API_KEY) return [200, xml("<status>fault</status><fault>IncorrectApiPasswordFault</fault><string>Incorrect API password.</string>")]
  if (body.includes("<createPacket>")) {
    const addressId = tag("addressId")
    if (addressId === "9999")
      return [200, xml("<status>fault</status><fault>PacketAttributesFault</fault><string>Packet attributes are not valid.</string><detail><attributes><fault><name>addressId</name><fault>Pickup point does not exist.</fault></fault></attributes></detail>")]
    const id = String(4000000000 + ++zSeq)
    zPackets.set(id, addressId)
    return [200, xml(`<status>ok</status><result><id>${id}</id><barcode>Z${id}</barcode><barcodeText>Z ${id.slice(0, 3)} ${id.slice(3, 7)} ${id.slice(7)}</barcodeText></result>`)]
  }
  if (body.includes("<cancelPacket>")) {
    if (zPackets.get(tag("packetId")) === "8888") return [200, xml("<status>fault</status><fault>CancelNotAllowedFault</fault><string>Packet cannot be cancelled.</string>")]
    return [200, xml("<status>ok</status><result/>")]
  }
  return [200, xml("<status>fault</status><fault>UnknownMethodFault</fault>")]
}

export const rustEnv = (medusa) => ({
  ...sharedEnv,
  ENGINE_WRITE: "1",
  MEDUSA_URL: medusa,
  COMGATE_API_URL: `${MOCK}/ext/payments.comgate.cz/v2.0`,
  IDOKLAD_API_URL: `${MOCK}/ext/api.idoklad.cz/v3`,
  IDOKLAD_TOKEN_URL: `${MOCK}/ext/identity.idoklad.cz/server/connect/token`,
  // Každé další volání ven (protokoly glazury, přílohy, překlad, obnovení obchodu…) na mock
  // jako `/ext/<host><cesta>` — totéž, co u Medusy dělá guard.cjs.
  EXTERNAL_MOCK_URL: MOCK,
})

// ── mock ───────────────────────────────────────────────────────────────────────
let calls = []
let replies = []
// Stav transakcí ComGate (full-test ho čte a nastavuje přímo).
export const comgate = new Map()
let seq = 0

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(typeof body === "string" ? body : JSON.stringify(body))
}

export const comgateRoute = (method, p, body) => {
  // p = /v2.0/…
  if (method === "POST" && p === "/v2.0/payment.json") {
    const b = JSON.parse(body || "{}")
    const transId = `MOCK-${String(++seq).padStart(4, "0")}-${Date.now().toString(36).toUpperCase().slice(-4)}`
    comgate.set(transId, { transId, status: "PENDING", price: b.price, curr: b.curr, refId: b.refId, test: b.test ? "true" : "false", method: b.method, label: b.label, email: b.email })
    return [200, { code: 0, message: "OK", transId, redirect: `https://payments.comgate.cz/client/instructions/index?id=${transId}` }]
  }
  // vrácení peněz: přijato (stav platby zůstává PAID jako u ComGate)
  if (method === "POST" && p === "/v2.0/refund.json") return [200, { code: 0, message: "OK" }]
  const m = /^\/v2\.0\/(payment|preauth)\/transId\/([^/]+)\.json$/.exec(p)
  if (m) {
    const t = comgate.get(decodeURIComponent(m[2]))
    if (!t) return [200, { code: 1400, message: "Neznámá transakce" }]
    if (method === "GET") return [200, { code: 0, message: "OK", ...t }]
    if (method === "DELETE") {
      t.status = "CANCELLED"
      return [200, { code: 0, message: "OK" }]
    }
    if (method === "PUT") {
      t.status = "PAID"
      return [200, { code: 0, message: "OK" }]
    }
  }
  return null
}

// iDoklad (API v3, obálka `{ Data, IsSuccess }`) — pevné odpovědi, stejné pro oba backendy:
// kontakt se nenajde a založí, faktura má vždy Id 7001 / číslo 20260001 (idempotenci drží
// metadata objednávky), PDF je malý soubor.
const MOCK_PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n").toString("base64")
const idOk = (Data) => [200, { Data, IsSuccess: true, Message: null, ErrorCode: 0 }]
export const idokladRoute = (method, p) => {
  if (method === "POST" && p.startsWith("/ext/identity.idoklad.cz/")) return [200, { access_token: "mock-idoklad-token", expires_in: 3600, token_type: "Bearer" }]
  const api = "/ext/api.idoklad.cz/v3"
  if (!p.startsWith(api)) return null
  const r = `${method} ${p.slice(api.length)}`
  if (r === "GET /Contacts") return idOk({ Items: [], TotalItems: 0 })
  if (r === "POST /Contacts") return idOk({ Id: 4001 })
  if (r === "GET /Countries") return idOk({ Items: [{ Id: 2, Code: "CZ" }] })
  if (r === "GET /Currencies") return idOk({ Items: [{ Id: 3, Code: "EUR" }] })
  if (r === "GET /BankAccounts") return idOk({ Items: [{ Id: 1, CurrencyId: 3, IsDefault: true, Iban: "CZ00 2010 0000 0000 0000 0002", Swift: "FIOBCZPP", AccountNumber: "2000000002", BankId: 5 }] })
  if (r === "GET /ExchangeRates") return idOk({ Items: [{ Id: 9, ExchangeRateValue: 25.1, Amount: 1 }] })
  if (r === "GET /IssuedInvoices/Default") return idOk({ CurrencyId: 1, DateOfMaturity: "2026-12-19", DocumentSerialNumber: 7, NumericSequenceId: 11, PaymentOptionId: 1, IsIncomeTax: true, AccountNumber: "123456789", BankId: 4, Iban: "CZ65 0800 0000 1920 0014 5399", Swift: "GIBACZPX" })
  if (r === "GET /PaymentOptions") return idOk({ Items: [{ Id: 1, Name: "Převodem", Code: "B" }, { Id: 2, Name: "Platební kartou", Code: "K" }, { Id: 3, Name: "Dobírka", Code: "D" }] })
  if (r === "POST /IssuedInvoices") return idOk({ Id: 7001, DocumentNumber: "20260001" })
  if (/^GET \/Reports\/IssuedInvoice\/\d+\/Pdf$/.test(r)) return idOk(MOCK_PDF)
  if (/^PUT \/IssuedDocumentPayments\/FullyPay\/\d+$/.test(r)) return idOk({})
  // Dobropis (vrácení peněz k žádosti): koncept z faktury, založení, PDF.
  if (/^GET \/CreditNotes\/Default\/\d+$/.test(r))
    return idOk({ Description: "Dobropis", Items: [
      { Name: "Zboží", Amount: 1, UnitPrice: 1000, PriceType: 0, VatRateType: 2, IsTaxMovement: false, DiscountPercentage: 0, ItemType: 0 },
      { Name: "Poštovné", Amount: 1, UnitPrice: 89, PriceType: 0, VatRateType: 2, IsTaxMovement: false, DiscountPercentage: 0, ItemType: 0 },
    ] })
  if (r === "POST /CreditNotes") return idOk({ Id: 8001, DocumentNumber: "D20260001" })
  if (/^GET \/Reports\/CreditNote\/\d+\/Pdf$/.test(r)) return idOk(MOCK_PDF)
  return null
}

export const startMock = () =>
  new Promise((ok) => {
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8")
        const u = new URL(req.url, "http://x")
        if (u.pathname.startsWith("/__mock/")) {
          if (u.pathname === "/__mock/reset") {
            calls = []
            cpSeq = 0
            zSeq = 0
            return send(res, 200, { ok: true })
          }
          if (u.pathname === "/__mock/calls") {
            // Celý běh admin-write-check (7. 12.) shodil mock na `RangeError: Invalid string length`
            // (záznam přes 512 MB, příčina nenalezena) — a s ním celý stack. Místo pádu: obří těla
            // zkrátit a do logu napsat, která volání to byla.
            try {
              return send(res, 200, JSON.stringify(calls))
            } catch (e) {
              const big = calls.filter((c) => (c.body?.length ?? 0) > 1_000_000)
              console.error(`[mock] záznam volání nejde poslat (${e.message}): ${calls.length} volání, obří těla: ${big.map((c) => `${c.method} ${c.path} ${c.body.length}`).join(", ")}`)
              return send(res, 200, calls.map((c) => ((c.body?.length ?? 0) > 1_000_000 ? { ...c, body: `<tělo ${c.body.length} znaků>` } : c)))
            }
          }
          if (u.pathname === "/__mock/replies") {
            replies = JSON.parse(body || "[]")
            return send(res, 200, { ok: true })
          }
          const cm = /^\/__mock\/comgate\/(.+)$/.exec(u.pathname)
          if (cm) {
            const t = comgate.get(decodeURIComponent(cm[1]))
            if (!t) return send(res, 404, { message: "no tx" })
            if (req.method === "POST") Object.assign(t, JSON.parse(body || "{}"))
            return send(res, 200, t)
          }
          if (u.pathname === "/__mock/comgate-all") return send(res, 200, [...comgate.values()])
          return send(res, 404, {})
        }
        const sig = u.pathname.startsWith(`/ext/${CP_HOST}/`) ? cpSignature(req.headers, body) : undefined
        calls.push({ method: req.method, path: u.pathname, query: u.search, body, at: Date.now(), auth: req.headers.authorization ?? null, ...(sig ? { sig } : {}) })
        const route = `${req.method} ${u.pathname}`
        const r = replies.find((x) => (x.route.endsWith("*") ? route.startsWith(x.route.slice(0, -1)) : x.route === route))
        if (r) return send(res, r.status ?? 200, r.body)
        if (route === "POST /api/internal/email/send") return send(res, 200, { id: `em_mock_${calls.length}`, status: "sent", subject: "x" })
        if (route === "POST /api/internal/pdf/render") {
          return import("./pdf-render.mjs")
            .then(({ renderPdf }) => renderPdf(JSON.parse(body || "{}")))
            .then((bytes) => {
              res.writeHead(200, { "content-type": "application/pdf" })
              res.end(Buffer.from(bytes))
            })
            .catch((e) => send(res, e?.status ?? 500, { message: String(e?.message ?? e) }))
        }
        const idk = idokladRoute(req.method, u.pathname)
        if (idk) return send(res, idk[0], idk[1])
        if (req.method === "HEAD" && u.pathname.startsWith("/ext/")) {
          res.writeHead(200, { "content-type": "application/pdf" })
          return res.end()
        }
        if (sig !== undefined) {
          if (sig !== "ok") return send(res, 401, { errors: [{ message: `mock nAPI: ${sig}` }] })
          return cpRoute(req.method, u.pathname, body).then((r) => send(res, r[0], r[1])).catch((e) => send(res, 500, { message: String(e) }))
        }
        const zr = zasilkovnaRoute(req.method, u.pathname, body)
        if (zr) {
          res.writeHead(zr[0], { "content-type": "text/xml; charset=utf-8" })
          return res.end(zr[1])
        }
        const cg = u.pathname.startsWith("/ext/payments.comgate.cz") ? comgateRoute(req.method, u.pathname.slice("/ext/payments.comgate.cz".length), body) : null
        if (cg) return send(res, cg[0], cg[1])
        return send(res, 404, { message: "mock: no route" })
      })
    })
    server.listen(MOCK_PORT, "127.0.0.1", () => ok(server))
  })

// ── Medusa ─────────────────────────────────────────────────────────────────────
const startMedusa = () => {
  const cli = path.join(backend, "node_modules/@medusajs/cli/cli.js")
  const p = spawn(process.execPath, [cli, "develop"], {
    cwd: backend,
    env: {
      ...process.env,
      ...sharedEnv,
      ...(CARRIERS ? carrierMedusaEnv : {}),
      PORT: String(MEDUSA_PORT),
      MEDUSA_WORKER_MODE: "server",
      MEDUSA_DISABLE_ADMIN: "true",
      MEDUSA_DISABLE_TELEMETRY: "true",
      NODE_OPTIONS: `--require ${path.join(here, "jobs-check", "guard.cjs")}`,
      JOBS_CHECK_MOCK: MOCK,
      REDIS_URL: "",
      TZ: "UTC",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const log = (d) => process.stdout.write(`[medusa] ${d}`)
  p.stdout.on("data", log)
  p.stderr.on("data", log)
  p.on("close", (c) => console.log(`[medusa] skončila ${c}`))
  return p
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startMock()
  console.log(`mock ${MOCK}`)
  console.log(`Rust: ${Object.entries({ ...rustEnv(`http://localhost:${MEDUSA_PORT}`), ...(CARRIERS ? carrierRustEnv : {}) }).map(([k, v]) => `${k}=${v}`).join(" ")}`)
  if (!process.argv.includes("--mock-only")) startMedusa()
}
