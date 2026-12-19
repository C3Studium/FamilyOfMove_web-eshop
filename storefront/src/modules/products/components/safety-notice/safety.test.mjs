import assert from "node:assert/strict"
import { test } from "node:test"

import {
  isElectricalEquipment,
  manufacturerFor,
  productCodesOf,
  safetySentencesFor,
} from "./safety.ts"

const texty = {
  "bezpecnost.kotveni": "KOTVENI",
  "bezpecnost.mraz": "MRAZ",
  "bezpecnost.strepy": "STREPY",
  "bezpecnost.elektro": "ELEKTRO",
}
const facts = { "seller.name": "Alex Novak", "seller.address": "Ulice 1, 100 00 Praha", "seller.email": "info@eshop.example" }

test("doorbell buttons get mounting, shards and the low-voltage sentence", () => {
  const { sentences } = safetySentencesFor(["plochá"], "", texty, true)
  assert.deepEqual(sentences, ["KOTVENI", "STREPY", "ELEKTRO"])
})

test("a flower pot gets frost and shards, nothing electrical", () => {
  const { sentences } = safetySentencesFor(["květináče"], "", texty, true)
  assert.deepEqual(sentences, ["MRAZ", "STREPY"])
})

test("an empty admin text drops the sentence (the switch in admin)", () => {
  const { sentences } = safetySentencesFor(["klasik"], "", { ...texty, "bezpecnost.elektro": "" }, true)
  assert.deepEqual(sentences, ["KOTVENI", "STREPY"])
})

test("shards only for a product marked as fragile", () => {
  assert.deepEqual(safetySentencesFor(["doplnky"], "", texty).sentences, [])
  assert.deepEqual(safetySentencesFor(["doplnky"], "", texty, true).sentences, ["STREPY"])
})

test("food claim is still recognised as before", () => {
  assert.equal(safetySentencesFor([], "Použité glazury jsou zdravotně nezávadné.", texty).foodClaim, true)
  assert.equal(safetySentencesFor([], "Není určeno pro styk s potravinami.", texty).foodClaim, false)
})

test("take-back notice: doorbell buttons by category, other devices by product flag", () => {
  assert.equal(isElectricalEquipment(["klasik"], null), true)
  assert.equal(isElectricalEquipment(["bezdrátové-zvonky"], {}), false) // the mounting box is not EEE
  assert.equal(isElectricalEquipment(["bezdrátové-zvonky"], { elektrozarizeni: true }), true)
  assert.equal(isElectricalEquipment(["bezdrátové-zvonky"], { elektrozarizeni: "true" }), true)
  assert.equal(isElectricalEquipment(["květináče"], null), false)
})

test("manufacturer is majitelka unless the product names another one", () => {
  assert.deepEqual(manufacturerFor(null, facts), { name: "Alex Novak", address: "Ulice 1, 100 00 Praha", email: "info@eshop.example", own: true })
  assert.deepEqual(
    manufacturerFor({ vyrobce_nazev: "ELEKTROBOCK CZ s.r.o.", vyrobce_adresa: "Kuřim", vyrobce_email: "" }, facts),
    { name: "ELEKTROBOCK CZ s.r.o.", address: "Kuřim", email: "", own: false }
  )
})

test("product codes: SKUs of the variants, without duplicates or blanks", () => {
  assert.deepEqual(productCodesOf([{ sku: "ES-0012" }]), ["ES-0012"])
  assert.deepEqual(productCodesOf([{ sku: "ES-0012-1" }, { sku: "" }, { sku: "ES-0012-2" }, { sku: "ES-0012-1" }]), ["ES-0012-1", "ES-0012-2"])
  assert.deepEqual(productCodesOf(undefined), [])
})
