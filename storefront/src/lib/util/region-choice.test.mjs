import assert from "node:assert/strict"
import { test } from "node:test"

import { decideCountry } from "./region-choice.ts"

const cz = new Set(["cz"])
const both = new Set(["cz", "sk"])
const go = (pathname, enabled = cz, chosen) =>
  decideCountry({ pathname, enabled, chosen, fallback: "cz" })

test("bez volby jde každý na výchozí obchod", () => {
  assert.deepEqual(go("/"), { country: "cz", rest: "", inUrl: false })
  assert.deepEqual(go("/store", both), { country: "cz", rest: "/store", inUrl: false })
})

test("země v adrese má přednost před zapamatovanou volbou", () => {
  assert.deepEqual(go("/cz/store", both, "sk"), { country: "cz", rest: "", inUrl: true })
  assert.deepEqual(go("/SK", both), { country: "sk", rest: "", inUrl: true })
})

test("zapamatovaná volba platí jen pro zapnutý region", () => {
  assert.equal(go("/", both, "sk").country, "sk")
  assert.equal(go("/", cz, "sk").country, "cz")
  assert.equal(go("/", both, "<x>").country, "cz")
})

test("adresa vypnutého regionu se přepíše, nevznikne /cz/sk/…", () => {
  assert.deepEqual(go("/sk"), { country: "cz", rest: "", inUrl: false })
  assert.deepEqual(go("/sk/"), { country: "cz", rest: "", inUrl: false })
  assert.deepEqual(go("/sk/store/produkt"), { country: "cz", rest: "/store/produkt", inUrl: false })
  assert.deepEqual(go("/sklad"), { country: "cz", rest: "/sklad", inUrl: false })
})

test("bez regionů se nikam neposílá", () => {
  assert.equal(go("/store", new Set()).country, undefined)
})
