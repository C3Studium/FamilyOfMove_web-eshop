import assert from "node:assert/strict"
import { test } from "node:test"

import { sameOriginMedia } from "./cms-media.ts"

const SUPA = "https://abc123.supabase.co"

test("CMS media from Supabase go through our own domain (no visitor IP to Supabase)", () => {
  assert.equal(
    sameOriginMedia(`${SUPA}/storage/v1/object/public/cms-media/uploads/47/x-galerie-1.jpg`, SUPA),
    "/cms-media/uploads/47/x-galerie-1.jpg"
  )
})

test("other addresses stay as they are", () => {
  assert.equal(sameOriginMedia("/assets/img/2.jpg", SUPA), "/assets/img/2.jpg")
  assert.equal(sameOriginMedia("https://media.eshop.example/a.jpg", SUPA), "https://media.eshop.example/a.jpg")
  assert.equal(sameOriginMedia(`${SUPA}/storage/v1/object/public/jiny-bucket/a.jpg`, SUPA), `${SUPA}/storage/v1/object/public/jiny-bucket/a.jpg`)
})

test("without a configured Supabase address nothing changes", () => {
  assert.equal(sameOriginMedia(`${SUPA}/storage/v1/object/public/cms-media/a.jpg`, ""), `${SUPA}/storage/v1/object/public/cms-media/a.jpg`)
})
