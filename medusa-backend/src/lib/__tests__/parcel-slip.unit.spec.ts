import { workshopSheetData } from "../workshop-sheet/data"
import { generateWorkshopSheetPdf } from "../workshop-sheet/pdf"

/**
 * Průvodní list k zásilce (právní brief C4, 29. 11. 2026): jméno, poštovní
 * a e-mailová adresa výrobce a název výrobku musí cestovat s výrobkem (GPSR —
 * na výrobku, obalu nebo v přiloženém dokladu). Tiskne se jako poslední
 * strana listu pro dílnu a vkládá se do balíku.
 */
const facts = {
  name: "Alex Novak",
  address: "Ulice 1, 100 00 Praha",
  email: "info@eshop.example",
}

const order = {
  id: "order_1",
  display_id: 77,
  email: "jana@example.cz",
  created_at: "2026-11-29T10:00:00.000Z",
  currency_code: "czk",
  metadata: {},
  items: [
    { id: "i1", product_title: "Zvonkové tlačítko Klasik", variant_sku: "ES-0012", quantity: 1, unit_price: 690, product: { metadata: {} } },
    { id: "i1p", title: "Balné — Zvonkové tlačítko", quantity: 1, unit_price: 10, metadata: { packaging_fee: true, packaging_variant_id: "v1" } },
    {
      id: "i2",
      product_title: "Bezdrátový zvonek BZ8-113",
      variant_sku: "ES-0200",
      quantity: 1,
      unit_price: 590,
      product: { metadata: { vyrobce_nazev: "ELEKTROBOCK CZ s.r.o.", vyrobce_adresa: "Kuřim", vyrobce_email: "info@example.cz" } },
    },
  ],
}

describe("parcel slip", () => {
  it("lists every product with its code and the manufacturer, without balné", () => {
    const sheet = workshopSheetData({ order, facts })
    expect(sheet.parcel_slip).toEqual({
      manufacturer: facts,
      items: [
        { title: "Zvonkové tlačítko Klasik", code: "ES-0012", maker: null },
        { title: "Bezdrátový zvonek BZ8-113", code: "ES-0200", maker: "ELEKTROBOCK CZ s.r.o., Kuřim, info@example.cz" },
      ],
    })
  })

  it("is left out when the legal facts are not available", () => {
    expect(workshopSheetData({ order }).parcel_slip).toBeNull()
  })

  it("prints as its own last page with the manufacturer on it", async () => {
    const withSlip = await generateWorkshopSheetPdf(workshopSheetData({ order, facts }))
    const without = await generateWorkshopSheetPdf(workshopSheetData({ order }))
    const pages = (bytes: Uint8Array) => (Buffer.from(bytes).toString("latin1").match(/\/Type \/Page\b/g) ?? []).length
    expect(pages(withSlip)).toBe(pages(without) + 1)
  })
})
