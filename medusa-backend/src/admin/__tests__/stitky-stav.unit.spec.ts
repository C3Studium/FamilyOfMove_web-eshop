import { adresatNaStitek, chybaDobirky, chybyBaliku, chybyKomu, maxBaliku, pozadavek, VYCHOZI, type Stav } from "../components/stitky/stav"
import { ShippingLabelSchema } from "../../lib/shipping-label/input"

/** Formulář stránky Štítky: co chybí a co se pošle serveru. */
const plny: Stav = { ...VYCHOZI, jmeno: "Jana Nováková", ulice: "Těšínská 42", mesto: "Opava", psc: "746 01", telefon: "603 123 456", baliky: [{ velikost: "M", vaha: "4,2" }] }
const vydejna = { zip: "39701", name: "Písek 1", address: "Žižkova 270" }

describe("co ve formuláři chybí", () => {
  it("vyplněný nic, prázdný všechno", () => {
    expect(chybyKomu(plny)).toEqual({})
    expect(Object.keys(chybyKomu(VYCHOZI)).sort()).toEqual(["jmeno", "mesto", "psc", "telefon", "ulice"])
    expect(chybyBaliku(plny)).toEqual([{}])
    expect(chybyBaliku(VYCHOZI)).toEqual([{ velikost: "Vyberte velikost.", vaha: "Napište váhu v kg." }])
  })
  it("číslo domu, PSČ, e-mail, váha", () => {
    expect(chybyKomu({ ...plny, ulice: "Těšínská" }).ulice).toContain("číslo domu")
    expect(chybyKomu({ ...plny, psc: "7460" }).psc).toBeTruthy()
    expect(chybyKomu({ ...plny, email: "jana@" }).email).toBeTruthy()
    expect(chybyKomu({ ...plny, telefon: "", email: "jana@example.com" })).toEqual({})
    expect(chybyKomu({ ...plny, jmeno: "", firma: "Firma s.r.o." })).toEqual({})
    expect(chybyBaliku({ ...plny, baliky: [{ velikost: "S", vaha: "51" }] })[0].vaha).toContain("50")
  })
  it("Balíkovna chce místo a e-mail, adresu ne", () => {
    const nb: Stav = { ...VYCHOZI, sluzba: "NB", jmeno: "Jana", telefon: "603123456" }
    expect(Object.keys(chybyKomu(nb)).sort()).toEqual(["email", "vydejna"])
    expect(chybyKomu({ ...nb, email: "jana@example.com", vydejna })).toEqual({})
  })
  it("kolik balíků", () => {
    expect([maxBaliku("DR", false), maxBaliku("NB", false), maxBaliku("NB", true)]).toEqual([5, 1, 20])
  })
})

describe("dobírka", () => {
  it("prázdná je v pořádku, jinak celé koruny do 100 000", () => {
    expect(chybaDobirky(plny)).toBeUndefined()
    expect(chybaDobirky({ ...plny, dobirka: "1 500" })).toBeUndefined()
    expect(chybaDobirky({ ...plny, dobirka: "15,50" })).toContain("celých korunách")
    expect(chybaDobirky({ ...plny, dobirka: "abc" })).toBeTruthy()
    expect(chybaDobirky({ ...plny, dobirka: "100001" })).toContain("100 000")
  })
  it("do Balíkovny se neposílá, ani když zůstala vyplněná", () => {
    expect(pozadavek({ ...plny, dobirka: "1 500" }, "klic-0001").cod_amount).toBe(1500)
    expect(pozadavek({ ...plny, sluzba: "NB", dobirka: "1 500" }, "klic-0001").cod_amount).toBeNull()
    expect(chybaDobirky({ ...plny, sluzba: "NB", dobirka: "abc" })).toBeUndefined()
  })
})

describe("co formulář pošle, server přijme", () => {
  it("na adresu", () => {
    const body = pozadavek({ ...plny, krehke: true, hodnota: "2 500" }, "klic-0001")
    expect(ShippingLabelSchema.safeParse(body).success).toBe(true)
    expect(body).toMatchObject({ service: "DR", point: null, fragile: true, declared_value: 2500, parcels: [{ size: "M", weight_kg: 4.2 }] })
  })
  it("do Balíkovny: bez adresy a bez Křehkého, i když zůstaly vyplněné", () => {
    const s: Stav = { ...plny, sluzba: "NB", krehke: true, email: "jana@example.com", vydejna }
    const body = pozadavek(s, "klic-0001")
    expect(ShippingLabelSchema.safeParse(body).success).toBe(true)
    expect(body).toMatchObject({ point: vydejna, fragile: false, recipient: { street: "", city: "", postal_code: "" } })
    expect(adresatNaStitek(s)).toEqual({ name: "Jana Nováková", person: "", street: "", city: "Písek 1", postal_code: "39701" })
    expect(adresatNaStitek({ ...plny, firma: "Firma s.r.o." })).toMatchObject({ name: "Firma s.r.o.", person: "Jana Nováková" })
  })
})
