// Lokální R2 se skutečnými klienty e-shopu: `minio` (backend) a S3 driver
// ValeCMS (Studio). Když některý balík není nainstalovaný, jeho testy se přeskočí.
//   cd local && npm test
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { after, before, test } from "node:test"
import { pathToFileURL } from "node:url"

import { BACKEND_DIR, STOREFRONT_DIR } from "./config.mjs"
import { createR2Server } from "./r2.mjs"

const credentials = { accessKeyId: "test-key", secretAccessKey: "test-secret" }
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-r2-"))
let server
let base
let port

const tryRequire = (from, name) => {
  try {
    return createRequire(path.join(from, "package.json"))(name)
  } catch {
    return null
  }
}
const minio = tryRequire(BACKEND_DIR, "minio")
const valecmsS3 = path.join(STOREFRONT_DIR, "node_modules", "@c3studium", "valecms", "src", "server", "ports", "s3Storage.js")

before(async () => {
  server = createR2Server({ dataDir, credentials, buckets: ["eshop-media", "cms-media", "eshop-private"], privateBuckets: ["eshop-private"] })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  port = server.address().port
  base = `http://127.0.0.1:${port}`
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const client = (overrides = {}) =>
  new minio.Client({
    endPoint: "127.0.0.1",
    port,
    useSSL: false,
    accessKey: credentials.accessKeyId,
    secretKey: credentials.secretAccessKey,
    region: "auto",
    ...overrides,
  })

const urlOf = (bucket, key) => `${base}/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`

test("minio: nahrát, údaje, veřejně stáhnout, smazat", { skip: !minio && "backend nemá nainstalovaný minio" }, async () => {
  const c = client()
  const key = "orders/01ABC/Dárkový poukaz (1)+x.pdf"
  const body = Buffer.from("%PDF-1.4 obsah")
  await c.putObject("eshop-media", key, body, body.length, {
    "Content-Type": "application/pdf",
    "Cache-Control": "public, max-age=60",
    "x-amz-meta-sha256": "abc",
  })

  const stat = await c.statObject("eshop-media", key)
  assert.equal(stat.size, body.length)
  assert.equal(stat.metaData.sha256, "abc")

  const res = await fetch(urlOf("eshop-media", key))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "application/pdf")
  assert.equal(res.headers.get("cache-control"), "public, max-age=60")
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), body)

  const presigned = await c.presignedGetObject("eshop-media", key, 60)
  assert.equal((await fetch(presigned)).status, 200)

  await c.removeObject("eshop-media", key)
  assert.equal((await fetch(urlOf("eshop-media", key))).status, 404)
  await c.removeObject("eshop-media", key) // podruhé taky bez chyby, jako S3
})

test("minio: špatný tajný klíč nebo klíč selže jako na R2", { skip: !minio && "backend nemá nainstalovaný minio" }, async () => {
  const body = Buffer.from("x")
  await assert.rejects(
    client({ secretKey: "spatne" }).putObject("eshop-media", "a.txt", body, body.length),
    (error) => error.code === "SignatureDoesNotMatch"
  )
  await assert.rejects(
    client({ accessKey: "cizi" }).putObject("eshop-media", "a.txt", body, body.length),
    (error) => error.code === "InvalidAccessKeyId"
  )
  assert.equal((await fetch(urlOf("eshop-media", "a.txt"))).status, 404)
})

test("soukromý bucket: bez podpisu nic, s podepsaným odkazem ano", { skip: !minio && "backend nemá nainstalovaný minio" }, async () => {
  const c = client()
  const body = Buffer.from("%PDF štítek s adresou")
  await c.putObject("eshop-private", "orders/o1/stitek.pdf", body, body.length, { "Content-Type": "application/pdf" })
  assert.equal((await fetch(urlOf("eshop-private", "orders/o1/stitek.pdf"))).status, 403)
  const signed = await c.presignedGetObject("eshop-private", "orders/o1/stitek.pdf", 60)
  const res = await fetch(signed)
  assert.equal(res.status, 200)
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), body)
  const tampered = signed.replace("stitek.pdf", "jiny.pdf")
  assert.equal((await fetch(tampered)).status, 403)
})

test("bez podpisu se dá jen číst", async () => {
  const put = await fetch(urlOf("eshop-media", "anon.txt"), { method: "PUT", body: "x" })
  assert.equal(put.status, 403)
  const list = await fetch(`${base}/eshop-media?list-type=2`)
  assert.equal(list.status, 403)
  assert.equal((await fetch(urlOf("neni-bucket", "x.txt"))).status, 404)
})

test("Studio (ValeCMS s3 driver): put, get, list, veřejná adresa, smazat", { skip: !fs.existsSync(valecmsS3) && "storefront nemá nainstalovaný valecms" }, async () => {
  const { createS3Storage } = await import(pathToFileURL(valecmsS3).href)
  const storage = createS3Storage({
    endpoint: base,
    bucket: "cms-media",
    ...credentials,
    region: "auto",
    publicBase: base,
  })
  await storage.put("media/2026/hero.webp", Buffer.from("webp"), { contentType: "image/webp" })
  await storage.put("media/2026/hero.webp", Buffer.from("jiný"), { contentType: "image/webp" }) // bez upsert: zůstane původní
  await storage.put("jinde/logo.svg", Buffer.from("<svg/>"), { contentType: "image/svg+xml" })

  assert.equal((await storage.get("media/2026/hero.webp")).toString(), "webp")
  assert.deepEqual((await storage.list({ prefix: "media/" })).map((f) => f.key), ["media/2026/hero.webp"])

  const pub = await fetch(storage.publicUrl("media/2026/hero.webp"))
  assert.equal(pub.status, 200)
  assert.equal(pub.headers.get("content-type"), "image/webp")
  assert.equal((await fetch(storage.signedUrl("jinde/logo.svg"))).status, 200)

  await storage.remove(["media/2026/hero.webp", "nikdy-nebyl.png"])
  assert.equal((await fetch(storage.publicUrl("media/2026/hero.webp"))).status, 404)
})
