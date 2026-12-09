import {
  CZ_ONLY_MESSAGE,
  REGION_OFF_MESSAGE,
  deliveryRefusal,
  enabledDeliveryCountries,
  isRegionSalesDisabled,
  saleRegions,
} from "../delivery-countries"

const cz = { id: "reg_cz", metadata: null, countries: [{ iso_2: "cz" }] }
const europeOff = { id: "reg_eu", metadata: { sales_disabled: true }, countries: [{ iso_2: "SK" }] }
const europeOn = { id: "reg_eu", metadata: {}, countries: [{ iso_2: "sk" }] }

describe("delivery countries (právní brief A2/A3)", () => {
  it("reads the region switch from metadata, also as a string from the admin editor", () => {
    expect(isRegionSalesDisabled(europeOff)).toBe(true)
    expect(isRegionSalesDisabled({ metadata: { sales_disabled: "true" } })).toBe(true)
    expect(isRegionSalesDisabled(cz)).toBe(false)
    expect(isRegionSalesDisabled({ metadata: { sales_disabled: false } })).toBe(false)
    expect(isRegionSalesDisabled(null)).toBe(false)
  })

  it("delivers only to countries of regions that are switched on", () => {
    expect([...enabledDeliveryCountries([cz, europeOff])]).toEqual(["cz"])
    expect([...enabledDeliveryCountries([cz, europeOn])].sort()).toEqual(["cz", "sk"])
  })

  it("hides a switched-off region from the store list but keeps it in the data", () => {
    expect(saleRegions([cz, europeOff]).map((r) => r.id)).toEqual(["reg_cz"])
    expect(saleRegions([cz, europeOn]).map((r) => r.id)).toEqual(["reg_cz", "reg_eu"])
  })

  it("lets a Czech cart through, with or without an address yet", () => {
    const countries = enabledDeliveryCountries([cz, europeOff])
    expect(deliveryRefusal({ region: cz, shipping_address: { country_code: "cz" } }, countries)).toBeNull()
    expect(deliveryRefusal({ region: cz, shipping_address: { country_code: "CZ" } }, countries)).toBeNull()
    expect(deliveryRefusal({ region: cz, shipping_address: null }, countries)).toBeNull()
  })

  it("refuses a Slovak shipping address with the sentence from the brief", () => {
    const countries = enabledDeliveryCountries([cz, europeOff])
    expect(deliveryRefusal({ region: cz, shipping_address: { country_code: "sk" } }, countries)).toBe(CZ_ONLY_MESSAGE)
    expect(CZ_ONLY_MESSAGE).toBe(
      "Doručujeme pouze v České republice. Pokud nakupujete ze zahraničí, zvolte českou doručovací adresu, Balíkovnu nebo osobní odběr v provozovně."
    )
  })

  it("refuses any cart still sitting in a switched-off region, even before it has an address", () => {
    const countries = enabledDeliveryCountries([cz, europeOff])
    expect(deliveryRefusal({ region: europeOff, shipping_address: null }, countries)).toBe(REGION_OFF_MESSAGE)
    expect(deliveryRefusal({ region: europeOff, shipping_address: { country_code: "sk" } }, countries)).toBe(REGION_OFF_MESSAGE)
  })

  it("lets Slovakia through again once the region is switched back on", () => {
    const countries = enabledDeliveryCountries([cz, europeOn])
    expect(deliveryRefusal({ region: europeOn, shipping_address: { country_code: "sk" } }, countries)).toBeNull()
  })

  it("does not invent a Czech-only sentence when more countries are on", () => {
    const countries = enabledDeliveryCountries([cz, europeOn])
    const refusal = deliveryRefusal({ region: cz, shipping_address: { country_code: "de" } }, countries)
    expect(refusal).not.toBeNull()
    expect(refusal).not.toBe(CZ_ONLY_MESSAGE)
  })
})
