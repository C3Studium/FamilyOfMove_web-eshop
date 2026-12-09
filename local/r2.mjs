// Lokální R2: malý server, který mluví S3 API v rozsahu, jaký e-shop opravdu
// používá — backend přes balík `minio`, Studio (ValeCMS) přes vlastní podpis.
//
//   PUT    /<bucket>                založit bucket
//   HEAD   /<bucket>                existuje?
//   GET    /<bucket>?list-type=2    výpis (prefix, max-keys, continuation-token)
//   PUT    /<bucket>?policy         přijme a nic nedělá (bucket je vždy veřejný)
//   PUT    /<bucket>/<klíč>         nahrát
//   GET    /<bucket>/<klíč>         stáhnout — bez přihlášení, jako veřejný R2
//   HEAD   /<bucket>/<klíč>         údaje o souboru
//   DELETE /<bucket>/<klíč>         smazat (chybějící klíč je úspěch, jako S3)
//
// Zápis, mazání a výpis musí mít platný podpis AWS Signature V4 s lokálními
// klíči — špatný klíč tu selže stejně jako na skutečném R2. Neumí vícedílné
// nahrání (soubory nad 64 MB), kopírování ani verze; na to odpoví 501.
//
// Soubory leží v `.data/r2/<bucket>/o/<sha256 klíče>`, údaje vedle v `m/` —
// klíč jako název souboru by na Windows padal na znacích jako `:` nebo `*`.
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import fsp from "node:fs/promises"
import http from "node:http"
import path from "node:path"

const MAX_BODY = 100 * 1024 * 1024
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/

const sha256hex = (data) => createHash("sha256").update(data).digest("hex")
const hmac = (key, data) => createHmac("sha256", key).update(data).digest()

const xmlEscape = (value) =>
  String(value).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c])

/** RFC 3986 — tak, jak AWS kóduje v kanonickém požadavku. */
const rfc3986 = (value) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

const decodeComponent = (value) => {
  try {
    return decodeURIComponent(value.replace(/\+/g, "%20"))
  } catch {
    return value
  }
}

/** Segment cesty — `+` je v cestě doslova plus, ne mezera. */
const decodePath = (value) => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** Dvojice z dotazu tak, jak přišly (pořadí, opakování), už dekódované. */
const queryPairs = (rawQuery) =>
  rawQuery
    ? rawQuery.split("&").filter(Boolean).map((part) => {
        const eq = part.indexOf("=")
        return eq < 0
          ? [decodeComponent(part), ""]
          : [decodeComponent(part.slice(0, eq)), decodeComponent(part.slice(eq + 1))]
      })
    : []

const canonicalQuery = (pairs) =>
  pairs
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&")

class S3Error extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

const signingKey = (secret, date, region, service) =>
  hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), "aws4_request")

const sameHex = (a, b) => {
  const x = Buffer.from(String(a), "utf8")
  const y = Buffer.from(String(b), "utf8")
  return x.length === y.length && timingSafeEqual(x, y)
}

/**
 * Ověří podpis V4 v hlavičce `Authorization` nebo v adrese (presigned).
 * Vrací `null` u požadavku bez podpisu; špatný podpis vyhodí S3Error.
 */
export function verifySignature(req, { rawPath, rawQuery, credentials }) {
  const pairs = queryPairs(rawQuery)
  const query = new Map(pairs)
  const header = req.headers.authorization || ""
  let credential, signedHeaders, signature, amzDate, payloadHash

  if (header.startsWith("AWS4-HMAC-SHA256 ")) {
    const fields = Object.fromEntries(
      header.slice(17).split(",").map((part) => {
        const [k, ...v] = part.trim().split("=")
        return [k, v.join("=")]
      })
    )
    credential = fields.Credential
    signedHeaders = fields.SignedHeaders
    signature = fields.Signature
    amzDate = req.headers["x-amz-date"]
    payloadHash = req.headers["x-amz-content-sha256"] || "UNSIGNED-PAYLOAD"
  } else if (query.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256") {
    credential = query.get("X-Amz-Credential")
    signedHeaders = query.get("X-Amz-SignedHeaders")
    signature = query.get("X-Amz-Signature")
    amzDate = query.get("X-Amz-Date")
    payloadHash = "UNSIGNED-PAYLOAD"
    const expires = Number(query.get("X-Amz-Expires") || 0)
    const start = Date.parse(
      String(amzDate || "").replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z")
    )
    if (!Number.isFinite(start) || Date.now() > start + expires * 1000) {
      throw new S3Error(403, "AccessDenied", "Request has expired")
    }
  } else if (header) {
    throw new S3Error(400, "InvalidRequest", "Lokální R2 umí jen podpis AWS4-HMAC-SHA256")
  } else {
    return null
  }

  if (!credential || !signedHeaders || !signature || !amzDate) {
    throw new S3Error(400, "AuthorizationHeaderMalformed", "Neúplný podpis")
  }
  const [accessKeyId, date, region, service, terminator] = credential.split("/")
  if (accessKeyId !== credentials.accessKeyId) {
    throw new S3Error(403, "InvalidAccessKeyId", "Neznámý přístupový klíč — vezměte ho z `node local/stack.mjs env`")
  }
  if (terminator !== "aws4_request") {
    throw new S3Error(400, "AuthorizationHeaderMalformed", "Neplatný rozsah podpisu")
  }

  const names = signedHeaders.split(";")
  const canonicalHeaders = names
    .map((name) => {
      const raw = req.headers[name]
      const value = Array.isArray(raw) ? raw.join(",") : String(raw ?? "")
      return `${name}:${value.trim().replace(/\s+/g, " ")}\n`
    })
    .join("")
  const canonicalRequest = [
    req.method,
    rawPath,
    canonicalQuery(pairs.filter(([k]) => k !== "X-Amz-Signature")),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n")
  const scope = `${date}/${region}/${service}/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonicalRequest)].join("\n")
  const expected = createHmac("sha256", signingKey(credentials.secretAccessKey, date, region, service))
    .update(stringToSign)
    .digest("hex")
  if (!sameHex(expected, signature)) {
    throw new S3Error(403, "SignatureDoesNotMatch", "Podpis nesedí — zkontrolujte tajný klíč (R2_SECRET_ACCESS_KEY / CMS_S3_SECRET_ACCESS_KEY)")
  }
  return { payloadHash }
}

/** Úložiště na disku: jeden adresář na bucket. */
function diskStore(root) {
  const bucketDir = (bucket) => path.join(root, bucket)
  const idOf = (key) => sha256hex(key)
  const objectPath = (bucket, key) => path.join(bucketDir(bucket), "o", idOf(key))
  const metaPath = (bucket, key) => path.join(bucketDir(bucket), "m", `${idOf(key)}.json`)

  const writeAtomic = async (file, data) => {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    await fsp.writeFile(tmp, data)
    await fsp.rename(tmp, file)
  }

  return {
    hasBucket: (bucket) => fs.existsSync(bucketDir(bucket)),
    async createBucket(bucket) {
      await fsp.mkdir(path.join(bucketDir(bucket), "o"), { recursive: true })
      await fsp.mkdir(path.join(bucketDir(bucket), "m"), { recursive: true })
    },
    async head(bucket, key) {
      try {
        return JSON.parse(await fsp.readFile(metaPath(bucket, key), "utf8"))
      } catch {
        return null
      }
    },
    read: (bucket, key) => fs.createReadStream(objectPath(bucket, key)),
    async put(bucket, key, body, meta) {
      const record = {
        key,
        size: body.length,
        etag: createHash("md5").update(body).digest("hex"),
        lastModified: new Date().toISOString(),
        ...meta,
      }
      await writeAtomic(objectPath(bucket, key), body)
      await writeAtomic(metaPath(bucket, key), JSON.stringify(record))
      return record
    },
    async remove(bucket, key) {
      await fsp.rm(metaPath(bucket, key), { force: true })
      await fsp.rm(objectPath(bucket, key), { force: true })
    },
    async list(bucket) {
      const dir = path.join(bucketDir(bucket), "m")
      const names = await fsp.readdir(dir).catch(() => [])
      const records = []
      for (const name of names) {
        if (!name.endsWith(".json")) continue
        try {
          records.push(JSON.parse(await fsp.readFile(path.join(dir, name), "utf8")))
        } catch {
          /* rozepsaný zápis — přeskočit */
        }
      }
      return records.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    },
  }
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new S3Error(413, "EntityTooLarge", "Soubor je větší než 100 MB"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, PUT, DELETE",
  "access-control-allow-headers": "*",
  "access-control-expose-headers": "ETag",
}

function sendXml(res, status, xml, extra = {}) {
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n${xml}`
  res.writeHead(status, { ...CORS, "content-type": "application/xml", "content-length": Buffer.byteLength(body), ...extra })
  res.end(body)
}

function sendError(res, error, resource) {
  const status = error instanceof S3Error ? error.status : 500
  const code = error instanceof S3Error ? error.code : "InternalError"
  sendXml(
    res,
    status,
    `<Error><Code>${code}</Code><Message>${xmlEscape(error.message)}</Message><Resource>${xmlEscape(resource)}</Resource></Error>`
  )
}

const objectHeaders = (record) => ({
  ...CORS,
  "content-type": record.contentType || "application/octet-stream",
  "content-length": String(record.size),
  etag: `"${record.etag}"`,
  "last-modified": new Date(record.lastModified).toUTCString(),
  ...(record.cacheControl ? { "cache-control": record.cacheControl } : {}),
  ...(record.contentDisposition ? { "content-disposition": record.contentDisposition } : {}),
  ...Object.fromEntries(Object.entries(record.userMeta || {})),
})

/**
 * @param {{ dataDir: string, credentials: { accessKeyId: string, secretAccessKey: string },
 *           buckets?: string[], log?: (line: string) => void,
 *           control?: (req, res, rawPath) => boolean }} options
 */
export function createR2Server({ dataDir, credentials, buckets = [], privateBuckets = [], log = () => {}, control }) {
  const store = diskStore(dataDir)
  // Soukromý bucket (doklady s osobními údaji) — jako R2 bez veřejné domény:
  // číst jde jen s podpisem (přihlášený klient nebo podepsaný odkaz).
  const isPrivateBucket = new Set(privateBuckets)

  const ready = Promise.all(buckets.map((bucket) => store.createBucket(bucket)))

  const handle = async (req, res) => {
    await ready
    const [rawPath, rawQuery = ""] = (req.url || "/").split("?", 2)
    if (control && control(req, res, rawPath)) return

    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS)
      res.end()
      return
    }

    const segments = rawPath.split("/").slice(1)
    const bucket = decodePath(segments[0] || "")
    const key = segments.slice(1).map(decodePath).join("/")
    const query = new Map(queryPairs(rawQuery))
    const resource = `/${bucket}${key ? `/${key}` : ""}`

    try {
      if (!bucket) throw new S3Error(400, "InvalidRequest", "Chybí bucket v cestě (lokální R2 používá path-style adresy)")
      if (!BUCKET_RE.test(bucket)) throw new S3Error(400, "InvalidBucketName", "Neplatný název bucketu")

      const auth = verifySignature(req, { rawPath, rawQuery, credentials })
      const isRead = (req.method === "GET" || req.method === "HEAD") && key
      if (!auth && !isRead) throw new S3Error(403, "AccessDenied", "Zápis a výpis potřebují podpis")
      if (!auth && isPrivateBucket.has(bucket)) throw new S3Error(403, "AccessDenied", "Soukromý bucket — jen s podepsaným odkazem")

      // ── Bucket ──
      if (!key) {
        if (req.method === "PUT" && query.has("policy")) {
          await readBody(req)
          res.writeHead(204, CORS)
          res.end()
          return
        }
        if (req.method === "PUT") {
          await store.createBucket(bucket)
          log(`bucket ${bucket} založen`)
          res.writeHead(200, { ...CORS, location: `/${bucket}` })
          res.end()
          return
        }
        if (!store.hasBucket(bucket)) throw new S3Error(404, "NoSuchBucket", "Bucket neexistuje")
        if (req.method === "HEAD") {
          res.writeHead(200, CORS)
          res.end()
          return
        }
        if (req.method === "GET" && query.has("location")) {
          sendXml(res, 200, `<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/">auto</LocationConstraint>`)
          return
        }
        if (req.method === "GET") {
          const prefix = query.get("prefix") || ""
          const maxKeys = Math.max(0, Math.min(1000, Number(query.get("max-keys") ?? 1000) || 0))
          const start = Number(query.get("continuation-token") || 0) || 0
          const startAfter = query.get("start-after") || ""
          const all = (await store.list(bucket)).filter((r) => r.key.startsWith(prefix) && (!startAfter || r.key > startAfter))
          const page = all.slice(start, start + maxKeys)
          const truncated = start + maxKeys < all.length
          const contents = page
            .map(
              (r) =>
                `<Contents><Key>${xmlEscape(r.key)}</Key><LastModified>${r.lastModified}</LastModified><ETag>"${r.etag}"</ETag><Size>${r.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`
            )
            .join("")
          sendXml(
            res,
            200,
            `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${start + maxKeys}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`
          )
          return
        }
        throw new S3Error(501, "NotImplemented", `${req.method} na bucket lokální R2 neumí`)
      }

      // ── Objekt ──
      if (!store.hasBucket(bucket)) throw new S3Error(404, "NoSuchBucket", "Bucket neexistuje")
      if (query.has("uploads") || query.has("uploadId")) {
        throw new S3Error(501, "NotImplemented", "Lokální R2 neumí vícedílné nahrání (soubory nad 64 MB)")
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const record = await store.head(bucket, key)
        if (!record) throw new S3Error(404, "NoSuchKey", "Soubor neexistuje")
        res.writeHead(200, objectHeaders(record))
        if (req.method === "HEAD") {
          res.end()
          return
        }
        store.read(bucket, key).on("error", () => res.destroy()).pipe(res)
        return
      }

      if (req.method === "PUT") {
        if (req.headers["x-amz-copy-source"]) throw new S3Error(501, "NotImplemented", "Lokální R2 neumí kopírování")
        const body = await readBody(req)
        if (/^[0-9a-f]{64}$/.test(auth.payloadHash) && !sameHex(sha256hex(body), auth.payloadHash)) {
          throw new S3Error(400, "XAmzContentSHA256Mismatch", "Obsah nesedí s podpisem")
        }
        const userMeta = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.startsWith("x-amz-meta-")))
        const record = await store.put(bucket, key, body, {
          contentType: req.headers["content-type"] || "application/octet-stream",
          cacheControl: req.headers["cache-control"] || null,
          contentDisposition: req.headers["content-disposition"] || null,
          userMeta,
        })
        log(`+ ${bucket}/${key} (${record.size} B)`)
        res.writeHead(200, { ...CORS, etag: `"${record.etag}"` })
        res.end()
        return
      }

      if (req.method === "DELETE") {
        await store.remove(bucket, key)
        log(`- ${bucket}/${key}`)
        res.writeHead(204, CORS)
        res.end()
        return
      }

      throw new S3Error(501, "NotImplemented", `${req.method} lokální R2 neumí`)
    } catch (error) {
      if (!(error instanceof S3Error)) log(`chyba ${req.method} ${resource}: ${error?.stack || error}`)
      else if (error.status >= 400 && error.code !== "NoSuchKey") log(`${error.status} ${error.code} ${req.method} ${resource}`)
      if (!res.headersSent) sendError(res, error, resource)
      else res.destroy()
    }
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) sendError(res, error, req.url || "/")
    })
  })
}
