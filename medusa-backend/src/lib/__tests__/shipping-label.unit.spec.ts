import {
  nazevSouboru,
  podaniZeStitku,
  popisPrijemce,
  rozdelJmeno,
  ShippingLabelSchema,
  variabilniSymbolStitku,
} from "../shipping-label/input"
import { cpSettings, submitShippingLabel } from "../shipping-label/submit"

/** Štítky bez objednávky (stránka Štítky, 30. 11. 2026). Bez sítě. */

const recipient = {
  name: "Jana Nováková",
  street: "Těšínská 42",
  city: "Opava",
  postal_code: "746 01",
  phone: "603 123 456",
  email: "jana@example.com",
}
const post = (over: Record<string, unknown> = {}) => ({
  request_key: "klic-0001",
  recipient,
  parcels: [{ weight_kg: 4.2, size: "M" }],
  ...over,
})
const parse = (over: Record<string, unknown> = {}) => ShippingLabelSchema.parse(post(over))
const messages = (over: Record<string, unknown>) => {
  const result = ShippingLabelSchema.safeParse(post(over))
  return result.success ? [] : result.error.issues.map((issue) => issue.message)
}
const odesilatel = { customerId: "U124", postCode: "10003", locationNumber: 195 }
const settings = { apiUrl: "https://x.test/", apiToken: "t", apiSecret: "s", ...odesilatel }

describe("kontrola formuláře", () => {
  it("vyplněná zásilka projde", () => {
    expect(messages({})).toEqual([])
  })
  it("pošta: chybí váha, velikost, číslo domu, PSČ", () => {
    expect(messages({ parcels: [{}] })).toEqual([
      "doplňte váhu v kg.",
      "vyberte velikost.",
    ])
    expect(messages({ recipient: { ...recipient, street: "Těšínská" } })[0]).toContain("číslo domu")
    expect(messages({ recipient: { ...recipient, postal_code: "7460" } })[0]).toContain("PSČ")
    expect(messages({ parcels: [{ weight_kg: 1, size: "S" }, {}] })).toEqual([
      "Balík 2: doplňte váhu v kg.",
      "Balík 2: vyberte velikost.",
    ])
  })
  it("na adresu stačí telefon, bez obojího ne", () => {
    expect(messages({ recipient: { ...recipient, email: "" } })).toEqual([])
    expect(messages({ recipient: { ...recipient, email: "", phone: "" } })[0]).toContain("telefon nebo e-mail")
    expect(messages({ recipient: { ...recipient, email: "jana@" } })[0]).toContain("e-mail")
  })
  it("Balíkovna: výdejna, e-mail, jeden balík, bez křehkého", () => {
    const point = { zip: "10000", name: "Praha 10", address: "" }
    expect(messages({ service: "NB", point })).toEqual([])
    expect(messages({ service: "NB" })[0]).toContain("výdejní místo")
    expect(messages({ service: "NB", point, fragile: true })[0]).toContain("Křehké")
    expect(messages({ service: "NB", point, recipient: { ...recipient, email: "" } })[0]).toContain("e-mail")
    expect(messages({ service: "NB", point, parcels: [{ weight_kg: 1, size: "S" }, { weight_kg: 1, size: "S" }] })[0]).toContain("jeden balík")
  })
  it("nejvýš pět balíků na adresu", () => {
    const six = Array.from({ length: 6 }, () => ({ weight_kg: 1, size: "S" }))
    expect(messages({ parcels: six })[0]).toContain("nejvýš 5")
  })
})

describe("podání České poště", () => {
  it("váha, velikost, Křehké a hodnota jdou do podání", () => {
    const telo = podaniZeStitku(parse({ fragile: true, declared_value: 2500 }), odesilatel, "2026-11-30") as any
    expect(telo.parcelServiceData.parcelParams).toMatchObject({ weight: "4.2", insuredValue: 2500, prefixParcelCode: "DR" })
    expect(telo.parcelServiceData.parcelServices).toEqual(["7", "M", "11"])
    expect(telo.parcelServiceData.parcelAddress).toMatchObject({ firstName: "Jana", surname: "Nováková", mobilNumber: "+420603123456" })
    expect(telo.parcelServiceData.parcelAddress.address).toMatchObject({ street: "Těšínská", houseNumber: "42", zipCode: "74601" })
    expect(telo.multipartParcelData).toBeUndefined()
    expect(telo.parcelServiceData.parcelParams.amount).toBeUndefined()
  })
  it("každý balík má svou váhu a velikost", () => {
    const telo = podaniZeStitku(
      parse({ parcels: [{ weight_kg: 4.2, size: "M" }, { weight_kg: 1.3, size: "S" }, { weight_kg: 12, size: "XL" }] }),
      odesilatel
    ) as any
    expect(telo.parcelServiceData.parcelParams).toMatchObject({ weight: "4.2", sequenceParcel: 1, quantityParcel: 3 })
    expect(telo.parcelServiceData.parcelServices).toContain("70")
    expect(telo.multipartParcelData.map((p: any) => [p.addParcelData.weight, p.addParcelDataServices])).toEqual([
      ["1.3", ["70", "S"]],
      ["12", ["70", "XL"]],
    ])
  })
  it("firma jde do pole `company`, Balíkovna na výdejnu", () => {
    const firma = podaniZeStitku(parse({ recipient: { ...recipient, company: "Firma s.r.o." } }), odesilatel) as any
    expect(firma.parcelServiceData.parcelAddress).toMatchObject({ company: "Firma s.r.o.", aditionAddress: "Jana Nováková" })
    expect(firma.parcelServiceData.parcelAddress).not.toHaveProperty("surname")
    const nb = podaniZeStitku(parse({ service: "NB", point: { zip: "100 00", name: "Praha", address: "" } }), odesilatel) as any
    expect(nb.parcelServiceData.parcelAddress.address).toEqual({ street: "Balíkovna", zipCode: "10000" })
  })
  it("jméno a příjmení z jednoho pole, popis a název souboru", () => {
    expect(rozdelJmeno("Anna Marie Dvořáková")).toEqual({ first_name: "Anna Marie", last_name: "Dvořáková" })
    expect(rozdelJmeno("Dvořák")).toEqual({ first_name: "", last_name: "Dvořák" })
    expect(popisPrijemce(parse({}))).toBe("Jana Nováková, Opava")
    expect(popisPrijemce(parse({ recipient: { ...recipient, company: "Firma s.r.o." } }))).toBe("Firma s.r.o., Jana Nováková, Opava")
    expect(nazevSouboru(parse({}), "DR1")).toBe("Stitek-jana-novakova-DR1.pdf")
  })
})

describe("dobírka", () => {
  it("částka, služba 41 a vlastní variabilní symbol jdou do podání", () => {
    const vs = variabilniSymbolStitku(new Date("2026-11-30T20:00:00Z"))
    const telo = podaniZeStitku({ ...parse({ cod_amount: 1500, fragile: true }), cod_vs: vs }, odesilatel) as any
    expect(telo.parcelServiceData.parcelParams).toMatchObject({ amount: 1500, vsVoucher: vs, insuredValue: 1500 })
    expect(telo.parcelServiceData.parcelServices).toEqual(["7", "M", "11", "41"])
  })
  it("udaná hodnota má přednost, bez dobírky se částka neposílá", () => {
    const s = podaniZeStitku({ ...parse({ cod_amount: 1500, declared_value: 2000 }), cod_vs: "9000000001" }, odesilatel) as any
    expect(s.parcelServiceData.parcelParams.insuredValue).toBe(2000)
    const bez = podaniZeStitku(parse({}), odesilatel) as any
    expect(bez.parcelServiceData.parcelParams.amount).toBeUndefined()
    expect(bez.parcelServiceData.parcelServices).not.toContain("41")
  })
  it("variabilní symbol: deset číslic, jiný po vteřině, nepotká se s číslem objednávky", () => {
    const a = variabilniSymbolStitku(new Date(1_796_000_000_000))
    const b = variabilniSymbolStitku(new Date(1_796_000_001_000))
    expect(a).toMatch(/^9\d{9}$/)
    expect(b).not.toBe(a)
  })
  it("jen na adresu, celé koruny, do 100 000", () => {
    const nb = { service: "NB", point: { zip: "10000", name: "Praha 10", address: "" } }
    expect(messages({ ...nb, cod_amount: 500 })[0]).toContain("na adresu")
    expect(messages({ cod_amount: 99.5 })[0]).toContain("celých korunách")
    expect(messages({ cod_amount: 100_001 })[0]).toContain("100 000")
    expect(messages({ cod_amount: null })).toEqual([])
  })
  it("bez variabilního symbolu se nepodá nic", async () => {
    const call = jest.fn()
    expect(await submitShippingLabel(parse({ cod_amount: 500 }), settings, call as never)).toMatchObject({ state: "failed" })
    expect(call).not.toHaveBeenCalled()
  })
})

describe("výsledek volání pošty", () => {
  const answer = (status: number, body: unknown) => async () => ({ status, body, raw: JSON.stringify(body) })
  const prijato = { responseHeader: { resultHeader: { responseCode: 1 }, resultParcelData: [{ parcelCode: "DR1U", parcelStateResponse: [] }], responsePrintParams: { file: "UERG" } } }

  it("přijato = číslo a štítek", async () => {
    expect(await submitShippingLabel(parse({}), settings, answer(200, prijato))).toEqual({ state: "done", codes: ["DR1U"], pdf: "UERG", error: null })
  })
  it("HTTP 200 s odmítnutím není přijato", async () => {
    const odmitnuto = { responseHeader: { resultHeader: { responseCode: 19, responseText: "BATCH_INVALID" }, resultParcelData: [{ parcelCode: "", parcelStateResponse: [{ responseCode: 261, responseText: "MISSING_SIZE_CATEGORY" }] }] } }
    const result = await submitShippingLabel(parse({}), settings, answer(200, odmitnuto))
    expect(result).toMatchObject({ state: "failed" })
    expect(result.error).toContain("velikostní kategorie")
  })
  it("výpadek spojení, 500 a odpověď bez čísla = neví se, ne „zkuste znovu“", async () => {
    const pad = await submitShippingLabel(parse({}), settings, async () => { throw new Error("timeout") })
    expect(pad).toMatchObject({ state: "unknown" })
    expect(pad.error).toContain("portálu pošty")
    expect(await submitShippingLabel(parse({}), settings, answer(503, {}))).toMatchObject({ state: "unknown" })
    expect(await submitShippingLabel(parse({}), settings, answer(200, { responseHeader: { resultHeader: { responseCode: 1 }, resultParcelData: [] } }))).toMatchObject({ state: "unknown" })
  })
  it("HTTP 400 = odmítnuto, nic nevzniklo", async () => {
    expect(await submitShippingLabel(parse({}), settings, answer(400, [{ message: "not allowed by the schema" }]))).toMatchObject({ state: "failed" })
  })
  it("volá se jednou a jen na parcelService", async () => {
    const call = jest.fn(answer(200, prijato))
    await submitShippingLabel(parse({}), settings, call as any)
    expect(call).toHaveBeenCalledTimes(1)
    expect((call.mock.calls[0] as unknown[]).slice(1, 3)).toEqual(["/ZSKService/v1/parcelService", "POST"])
  })
  it("přístupy jsou celé, nebo žádné", () => {
    const env = { BALIKOVNA_API_URL: "u", BALIKOVNA_API_TOKEN: "t", BALIKOVNA_API_SECRET: "s", BALIKOVNA_API_CUSTOMER_ID: "c", BALIKOVNA_API_POST_CODE: "p", BALIKOVNA_API_LOCATION_NUMBER: "1" }
    expect(cpSettings(env)).toMatchObject({ locationNumber: 1 })
    expect(cpSettings({ ...env, BALIKOVNA_API_LOCATION_NUMBER: "" })).toBeNull()
  })
})
