// Pojistka srovnávacího běhu Medusy: žádné volání ven. Každý fetch / http(s)
// na cizí host se přesměruje na místní mock (`/ext/<host><cesta>`), takže TS
// job mluví se stejným mockem jako Rust. Načítá se přes NODE_OPTIONS=--require.
const http = require("node:http")
const https = require("node:https")

const MOCK = process.env.JOBS_CHECK_MOCK // http://127.0.0.1:port
if (!MOCK) throw new Error("JOBS_CHECK_MOCK chybí — bez mocku Medusu nepouštím")
const mock = new URL(MOCK)
// Mock smí mít předponu cesty (`http://127.0.0.1:9354/a` — jeden mock pro dva backendy,
// full-test); `http.request` s objektem ji musí dostat taky, jinak by se ztratila.
const mockPrefix = mock.pathname.replace(/\/+$/, "")
const local = (host) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(String(host || "").replace(/:\d+$/, ""))

const rewrite = (u) => {
  const url = new URL(u)
  if (local(url.hostname) && !process.env.JOBS_CHECK_STRICT_LOCAL) return url.toString()
  if (local(url.hostname)) return url.toString()
  return `${MOCK}/ext/${url.hostname}${url.pathname}${url.search}`
}

const origFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
  return origFetch(rewrite(u), init)
}

const wrap = (mod, proto) => {
  const orig = mod.request
  mod.request = function (opts, ...rest) {
    if (typeof opts === "string" || opts instanceof URL) {
      const u = new URL(rewrite(opts.toString()))
      return http.request(u, ...rest)
    }
    const host = opts.hostname || opts.host
    if (local(host)) return orig.call(this, opts, ...rest)
    const o = { ...opts, protocol: "http:", hostname: mock.hostname, host: mock.hostname, port: mock.port,
      path: `${mockPrefix}/ext/${String(host).replace(/:\d+$/, "")}${opts.path || "/"}` }
    delete o.agent
    delete o.ca
    delete o.rejectUnauthorized
    return http.request(o, ...rest)
  }
}
wrap(https, "https:")

// Zastavený čas (JOBS_CHECK_NOW): `new Date()` i `Date.now()` vrací týž okamžik
// jako Rust (`JOBS_NOW`), takže texty s časem („V době 9:00–13:00“) sedí na minutu.
// Časovače (`setTimeout`) Date nepoužívají, boot Medusy to nerozbije.
if (process.env.JOBS_CHECK_NOW) {
  const fixed = Date.parse(process.env.JOBS_CHECK_NOW)
  const RealDate = Date
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed)
      else super(...args)
    }
    static now() {
      return fixed
    }
  }
  globalThis.Date = FixedDate
}
