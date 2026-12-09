import { hasFoodClaim } from "../glaze-protocols"

/**
 * Tvrzení o zdravotní nezávadnosti (právní brief C5 / P4 — tvrzení zůstávají,
 * majitelka má protokoly). Popis, který styk s potravinami naopak VYLUČUJE, nesmí
 * k objednávce přibalit protokol jako doklad nezávadnosti.
 */
describe("hasFoodClaim", () => {
  it("recognises the claims used in the catalogue", () => {
    expect(hasFoodClaim("Použité glazury jsou zdravotně nezávadné.")).toBe(true)
    expect(hasFoodClaim("Uvnitř glazované transparentní glazurou\n\nZdravotně nezávadné.")).toBe(true)
  })

  it("does not treat a 'not for food' statement as a claim", () => {
    expect(hasFoodClaim("Není určeno pro styk s potravinami.")).toBe(false)
    expect(hasFoodClaim("Pítko není určeno pro styk s potravinami.")).toBe(false)
    expect(hasFoodClaim("Nevhodné pro styk s potravinami.")).toBe(false)
  })

  it("ignores texts without any claim", () => {
    expect(hasFoodClaim("Květináč s podmiskou.")).toBe(false)
    expect(hasFoodClaim(null)).toBe(false)
  })
})
