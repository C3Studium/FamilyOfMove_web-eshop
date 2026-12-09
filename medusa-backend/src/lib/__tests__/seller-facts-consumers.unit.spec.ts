import { sellerContactEmail } from "../commission-inquiry"
import { LEGAL_FACT_DEFAULTS } from "../legal-facts"
import { protocolSeller } from "../reklamacni-protokol"

/**
 * Místa v backendu, kde stál prodávající natvrdo a teď ho říkají právní
 * údaje z administrace: reklamační protokol (PDF) a odpověď na potvrzení
 * poptávky. Oba potřebují údaj vždy — nevyplněný spadne na zálohu.
 */

describe("protocolSeller (reklamační protokol)", () => {
  it("prints the seller from the legal facts — person and IČO as in the terms", () => {
    expect(protocolSeller(LEGAL_FACT_DEFAULTS)).toEqual({
      name: "Alex Novak",
      address: "Ulice 1, 100 00 Praha",
      ico: "12345678",
      email: "info@eshop.example",
      phone: "+420 000 000 000",
    })
    expect(protocolSeller({ ...LEGAL_FACT_DEFAULTS, "seller.phone": "+420 600 000 000" }).phone).toBe(
      "+420 600 000 000"
    )
  })

  it("falls back per field — a document never misses the seller's address", () => {
    const seller = protocolSeller({ ...LEGAL_FACT_DEFAULTS, "seller.address": null })
    expect(seller.address).toBe("Ulice 1, 100 00 Praha")
    expect(protocolSeller(null).email).toBe("info@eshop.example")
  })
})

describe("sellerContactEmail (poptávka zakázky)", () => {
  const env = process.env
  beforeEach(() => {
    process.env = { ...env }
    delete process.env.SELLER_EMAIL
  })
  afterAll(() => {
    process.env = env
  })

  it("replies go to the contact e-mail from the legal facts", () => {
    expect(sellerContactEmail(" info@eshop.example ")).toBe("info@eshop.example")
  })

  it("without it, the old fallback (env, then the address from the terms)", () => {
    expect(sellerContactEmail(null)).toBe("info@eshop.example")
    process.env.SELLER_EMAIL = "atelier@example.cz"
    expect(sellerContactEmail(undefined)).toBe("atelier@example.cz")
  })
})
