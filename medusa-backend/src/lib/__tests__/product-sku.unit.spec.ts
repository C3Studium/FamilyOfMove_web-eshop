import { planMissingSkus } from "../product-sku"

/**
 * Kód výrobku (SKU) u každého prodávaného výrobku — identifikace podle GPSR
 * (právní brief C1, P7: „živé výrobky bez SKU — SKU doplnit a nechat je v obchodě").
 */
describe("planMissingSkus", () => {
  const product = (id: string, created: string, variants: Array<{ id: string; sku?: string | null }>) => ({
    id,
    created_at: created,
    variants,
  })

  it("numbers products in the order they were created, from ES-0001", () => {
    const plan = planMissingSkus(
      [
        product("p2", "2026-02-01", [{ id: "v2", sku: null }]),
        product("p1", "2026-01-01", [{ id: "v1", sku: "" }]),
      ],
      []
    )
    expect(plan).toEqual([
      { productId: "p1", variantId: "v1", sku: "ES-0001" },
      { productId: "p2", variantId: "v2", sku: "ES-0002" },
    ])
  })

  it("gives every variant of one product its own suffix", () => {
    const plan = planMissingSkus([product("p1", "2026-01-01", [{ id: "a" }, { id: "b" }])], [])
    expect(plan.map((row) => row.sku)).toEqual(["ES-0001-1", "ES-0001-2"])
  })

  it("never touches an existing SKU and continues after the highest KZ number", () => {
    const plan = planMissingSkus(
      [
        product("old", "2025-01-01", [{ id: "x", sku: "04-2" }]),
        product("p1", "2026-01-01", [{ id: "a", sku: null }]),
      ],
      ["04-2", "ES-0041", "ES-0007-2"]
    )
    expect(plan).toEqual([{ productId: "p1", variantId: "a", sku: "ES-0042" }])
  })

  it("keeps a product's suffix numbering when only some variants miss a SKU", () => {
    const plan = planMissingSkus([product("p1", "2026-01-01", [{ id: "a", sku: "MY-1" }, { id: "b" }])], ["MY-1"])
    expect(plan).toEqual([{ productId: "p1", variantId: "b", sku: "ES-0001-2" }])
  })

  it("skips a code that is already taken instead of colliding", () => {
    const plan = planMissingSkus([product("p1", "2026-01-01", [{ id: "a" }])], ["ES-0001-X", "es-0003"])
    expect(plan[0].sku).toBe("ES-0004")
  })

  it("does nothing when every variant already has a code", () => {
    expect(planMissingSkus([product("p1", "2026-01-01", [{ id: "a", sku: "ES-0001" }])], ["ES-0001"])).toEqual([])
  })
})
