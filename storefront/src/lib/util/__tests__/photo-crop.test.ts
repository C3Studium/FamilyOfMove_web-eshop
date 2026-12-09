import { test } from "node:test"
import assert from "node:assert/strict"
import { clampCrop, cropRect, initialCrop, MAX_ZOOM, panCrop } from "../photo-crop"

test("výchozí výřez je největší čtverec uprostřed", () => {
  assert.deepEqual(cropRect(400, 300, initialCrop(400, 300)), { sx: 50, sy: 0, side: 300 })
  assert.deepEqual(cropRect(300, 400, initialCrop(300, 400)), { sx: 0, sy: 50, side: 300 })
})

test("posun jde za prstem a zastaví se na okraji", () => {
  const start = initialCrop(400, 300)
  // Náhled 150 px ukazuje 300 bodů fotky → 10 px prstu = 20 bodů.
  assert.equal(panCrop(400, 300, start, 10, 0, 150).x, 180)
  assert.equal(panCrop(400, 300, start, 9999, 9999, 150).x, 150)
  assert.equal(panCrop(400, 300, start, -9999, 0, 150).x, 250)
  assert.equal(panCrop(400, 300, start, 0, 9999, 150).y, 150)
})

test("přiblížení má meze a po oddálení výřez nevyjede z fotky", () => {
  assert.equal(clampCrop(400, 300, { x: 0, y: 0, zoom: 99 }).zoom, MAX_ZOOM)
  assert.equal(clampCrop(400, 300, { x: 0, y: 0, zoom: 0 }).zoom, 1)
  const corner = clampCrop(400, 300, { x: 0, y: 0, zoom: 4 })
  const back = clampCrop(400, 300, { ...corner, zoom: 1 })
  const { sx, sy, side } = cropRect(400, 300, back)
  assert.ok(sx >= 0 && sy >= 0 && sx + side <= 400 && sy + side <= 300)
})
