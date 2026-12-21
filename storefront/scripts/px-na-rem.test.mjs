import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"

const { naRem } = createRequire(import.meta.url)("../postcss-px-na-rem.js")

test("px ze stylů se převedou na rem, při 16px základu beze změny velikosti", () => {
  assert.equal(naRem("10px -12.5px"), "0.625rem -0.78125rem")
  assert.equal(naRem("max(72px, min(5.3115vw, 9.8182svh))"), "max(4.5rem, min(5.3115vw, 9.8182svh))")
})

test("vlasové linky a nula zůstávají v px", () => {
  assert.equal(naRem("1.5px solid red"), "1.5px solid red")
  assert.equal(naRem("0px 2px"), "0px 2px")
  assert.equal(naRem("calc(var(--x) * 1px)"), "calc(var(--x) * 1px)")
})
