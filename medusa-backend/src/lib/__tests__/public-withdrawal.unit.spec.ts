import {
  orderNumberFrom,
  publicWithdrawalOutcome,
  PublicWithdrawalSchema,
} from "../claims/public-withdrawal"

/**
 * Veřejný formulář odstoupení od smlouvy (§ 1830a OZ, právní brief D1, P: „Always
 * accept + confirm receipt"): jméno, číslo objednávky, e-mail. Každé oznámení se
 * přijme a potvrdí; spárované s objednávkou se založí jako odstoupení, ostatní
 * dostane majitelka k ruční kontrole.
 */
describe("veřejné odstoupení", () => {
  it("reads the order number the way people type it", () => {
    expect(orderNumberFrom("1234")).toBe(1234)
    expect(orderNumberFrom(" #1234 ")).toBe(1234)
    expect(orderNumberFrom("Objednávka č. 77")).toBe(77)
    expect(orderNumberFrom("abc")).toBeNull()
    expect(orderNumberFrom("0")).toBeNull()
  })

  it("asks only for name, order number and e-mail; the note is optional", () => {
    expect(PublicWithdrawalSchema.safeParse({ name: "Jana", order_number: "12", email: "jana@example.cz" }).success).toBe(true)
    expect(PublicWithdrawalSchema.safeParse({ name: "", order_number: "12", email: "jana@example.cz" }).success).toBe(false)
    expect(PublicWithdrawalSchema.safeParse({ name: "Jana", order_number: "12", email: "jana" }).success).toBe(false)
    expect(PublicWithdrawalSchema.safeParse({ name: "Jana", order_number: "12", email: "jana@example.cz", note: "jen váza" }).success).toBe(true)
  })

  it("creates the withdrawal when the order and e-mail match and the rules allow it", () => {
    expect(
      publicWithdrawalOutcome({ order: { email: "Jana@Example.cz" }, email: "jana@example.cz", verdict: { ok: true } })
    ).toEqual({ mode: "claim" })
  })

  it("hands everything else to majitelka with the reason, never drops it", () => {
    expect(publicWithdrawalOutcome({ order: null, email: "jana@example.cz", verdict: null })).toEqual({
      mode: "manual",
      reason: "Objednávka s tímto číslem neexistuje.",
    })
    expect(
      publicWithdrawalOutcome({ order: { email: "jiny@example.cz" }, email: "jana@example.cz", verdict: { ok: true } })
    ).toEqual({ mode: "manual", reason: "E-mail neodpovídá e-mailu u objednávky." })
    expect(
      publicWithdrawalOutcome({
        order: { email: "jana@example.cz" },
        email: "jana@example.cz",
        verdict: { ok: false, message: "Lhůta uplynula." },
      })
    ).toEqual({ mode: "manual", reason: "Lhůta uplynula." })
  })
})
