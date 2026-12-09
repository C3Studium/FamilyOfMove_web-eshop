// Mock všech služeb mimo backend pro celý test — jeden server (:9354), strana v cestě
// (`/a/…` Medusa, `/b/…` Rust, `/c/…` Rust sám, `/s/…` seed, `/f/…` storefront).
//
// Odpovědi ComGate a iDokladu jsou TYTÉŽ jako u srovnání pokladny (`checkout-stack.mjs`,
// `comgateRoute` / `idokladRoute`), PDF dokladů kreslí týž kód jako storefront
// (`pdf-render.mjs`). Navíc: ČP nAPI (podání + štítek), kurzy ČNB, obnova obchodu,
// Zásilkovna. Každé volání se zaznamená (strana, cesta, tělo, čas).
//
//   GET  /__mock/calls?side=a&since=<ms>     záznam
//   POST /__mock/reset                       smaže záznam
//   POST /__mock/comgate/<transId>           {status, price…} — co ComGate „řekne“
//   /__nomedusa/<cesta>                      místo Medusy pro procházení adminu bez Medusy:
//                                            soubory adminu (/app) z Medusy A, vše ostatní
//                                            404 jako Rust bez MEDUSA_URL (a zaznamená se)
import http from "node:http"
import { comgate, comgateRoute, idokladRoute } from "../checkout-stack.mjs"
import { PORTS } from "./config.mjs"

export const calls = []
export const nomedusa = []
let seq = 0
let adminOrigin = null // Medusa se zapnutým adminem (jen pro /__nomedusa/app)
export const setAdminOrigin = (o) => (adminOrigin = o)

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "content-type": type })
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n")
const CNB = `05.12.2026 #236\nzemě|měna|množství|kód|kurz\nEMU|euro|1|EUR|25,100\nPolsko|zlotý|1|PLN|5,900\nUSA|dolar|1|USD|23,400\n`
// ČP nAPI: podání přijato (responseCode 1), číslo zásilky a PDF štítku v odpovědi.
const cpParcel = (body) => {
  let n = 1
  try {
    n = Math.max(1, JSON.parse(body || "{}")?.parcelServiceData?.parcelData?.length ?? 1)
  } catch {}
  const parcels = Array.from({ length: n }, (_, i) => ({ parcelCode: `DR00000000${i + 1}CZ`, parcelStateResponse: [{ responseCode: 1, responseText: "OK" }] }))
  return { responseHeader: { resultHeader: { responseCode: 1, responseText: "OK" }, resultParcelData: parcels }, responsePrintParams: { file: PDF.toString("base64") } }
}

const route = async (side, method, p, query, body, res) => {
  if (method === "POST" && p === "/api/internal/email/send") return send(res, 200, { id: `em_mock_${seq}`, status: "sent", subject: "x" })
  if (method === "POST" && p === "/api/internal/pdf/render") {
    try {
      const { renderPdf } = await import("../pdf-render.mjs")
      const bytes = await renderPdf(JSON.parse(body || "{}"))
      return send(res, 200, Buffer.from(bytes), "application/pdf")
    } catch (e) {
      return send(res, e?.status ?? 500, { message: String(e?.message ?? e) })
    }
  }
  // obnova obchodu (vnitřní i veřejná adresa obchodu)
  if (p === "/api/revalidate" || p.startsWith("/ext/obchod.test/")) return send(res, 200, { revalidated: true, now: 0 })
  const idk = idokladRoute(method, p)
  if (idk) return send(res, idk[0], idk[1])
  // seznam platebních metod (výběr v pokladně)
  if (method === "GET" && p === "/ext/payments.comgate.cz/v2.0/method.json") {
    return send(res, 200, { methods: [
      { id: "CARD_CZ_CSOB_2", name: "Platební karta", description: "Online platba kartou", logo: "https://payments.comgate.cz/assets/images/logos/CARD_CZ_CSOB_2.png" },
      { id: "BANK_CZ_RB", name: "Raiffeisenbank", description: "Platba převodem", logo: "https://payments.comgate.cz/assets/images/logos/BANK_CZ_RB.png" },
    ] })
  }
  // vrácení peněz (checkout-stack ho nemá)
  if (method === "POST" && p === "/ext/payments.comgate.cz/v2.0/refund.json") return send(res, 200, { code: 0, message: "OK" })
  if (p.startsWith("/ext/payments.comgate.cz")) {
    const cg = comgateRoute(method, p.slice("/ext/payments.comgate.cz".length), body)
    if (cg) return send(res, cg[0], cg[1])
  }
  if (p.startsWith("/ext/www.cnb.cz/")) return send(res, 200, CNB, "text/plain; charset=utf-8")
  if (method === "POST" && /^\/ext\/b2b-test\.postaonline\.cz\/.*\/ZSKService\/v1\/parcelService$/.test(p)) return send(res, 200, cpParcel(body))
  if (method === "HEAD" && p.startsWith("/ext/")) return send(res, 200, "", "application/pdf")
  return send(res, 404, { message: "mock: no route" })
}

// Místo Medusy pro admin bez Medusy: soubory adminu se vezmou z Medusy A (adresa
// backendu v nich se přepíše na tuhle cestu — Rust ji pak přepíše na svou), všechno
// ostatní dostane 404 přesně jako Rust bez MEDUSA_URL a zapíše se do `nomedusa`.
const STUB = `http://127.0.0.1:${PORTS.mock}/__nomedusa`
const noMedusa = async (req, res, p, query, body) => {
  if (p.startsWith("/app") && adminOrigin) {
    try {
      const r = await fetch(`${adminOrigin}${p}${query}`, { method: req.method, headers: { accept: req.headers.accept ?? "*/*" }, redirect: "manual" })
      const type = r.headers.get("content-type") ?? ""
      let out = Buffer.from(await r.arrayBuffer())
      if (/javascript|html/.test(type)) out = Buffer.from(out.toString("utf8").replaceAll("https://admin.obchod.test", STUB))
      const h = { "content-type": type }
      if (r.headers.get("location")) h.location = r.headers.get("location")
      res.writeHead(r.status, h)
      return res.end(out)
    } catch (e) {
      return send(res, 502, { message: String(e) })
    }
  }
  nomedusa.push({ method: req.method, path: p, query, at: Date.now() })
  return send(res, 404, { type: "not_found", message: `Route ${req.method} ${p} not found` })
}

export const startMock = () =>
  new Promise((ok, fail) => {
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", async () => {
        const body = Buffer.concat(chunks).toString("utf8")
        const u = new URL(req.url, "http://x")
        if (u.pathname.startsWith("/__mock/")) {
          if (u.pathname === "/__mock/reset") {
            calls.length = 0
            nomedusa.length = 0
            return send(res, 200, { ok: true })
          }
          if (u.pathname === "/__mock/calls") {
            const side = u.searchParams.get("side")
            const since = Number(u.searchParams.get("since") ?? 0)
            return send(res, 200, calls.filter((c) => (!side || c.side === side) && c.at >= since))
          }
          const cm = /^\/__mock\/comgate\/(.+)$/.exec(u.pathname)
          if (cm) {
            const t = comgate.get(decodeURIComponent(cm[1]))
            if (!t) return send(res, 404, { message: "no tx" })
            if (req.method === "POST") Object.assign(t, JSON.parse(body || "{}"))
            return send(res, 200, t)
          }
          return send(res, 404, {})
        }
        if (u.pathname.startsWith("/__nomedusa")) return noMedusa(req, res, u.pathname.slice("/__nomedusa".length) || "/", u.search, body)
        const m = /^\/([a-z])(\/.*)$/.exec(u.pathname)
        if (!m) return send(res, 404, { message: "mock: bez strany" })
        const [, side, p] = m
        calls.push({ seq: ++seq, side, method: req.method, path: p, query: u.search, body, at: Date.now(), auth: req.headers.authorization ?? null })
        try {
          await route(side, req.method, p, u.search, body, res)
        } catch (e) {
          send(res, 500, { message: String(e) })
        }
      })
    })
    server.on("error", fail)
    server.listen(PORTS.mock, "127.0.0.1", () => ok(server))
  })

/** Zaznamenaná volání strany od času `since` (v procesu, bez HTTP). */
export const callsOf = (side, since = 0) => calls.filter((c) => c.side === side && c.at >= since)
/** Co ComGate „řekne“ o transakci. */
export const setComgate = (transId, patch) => {
  const t = comgate.get(transId)
  if (!t) return false
  Object.assign(t, patch)
  return true
}
