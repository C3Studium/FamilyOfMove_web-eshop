jest.mock("../merchant-settings", () => ({
  getLegalFacts: async () => ({ facts: { "seller.name": "Alex Novak", "seller.address": "Ulice 1, 100 00 Praha" } }),
}))

import { readFileSync } from "fs"
import { join } from "path"
import { PDFDocument } from "pdf-lib"

import { POST } from "../../api/admin/shipping-labels/blank/route"
import { postCodeOf } from "../shipping-label/sender"

import { prvkyStitku, pscSMezerou, radkyOdesilatele, vahaNaStitku, type PodobaStitku, type PrvekTextu } from "../shipping-label/blank-layout"
import { BlankLabelSchema, generateBlankLabelPdf, nazevPrazdneho } from "../shipping-label/blank-pdf"

/** Prázdný štítek České pošty (stránka Štítky, 30. 11. 2026). Bez sítě. */

const sender = { name: "Alex Novak", address: "Ulice 1, 100 00 Praha" }
const stitek = (over: Partial<PodobaStitku> = {}): PodobaStitku => ({
  service: "DR",
  sender,
  recipient: null,
  postCode: "39701",
  parcels: [{ size: "M", weight_kg: null }],
  fragile: false,
  ...over,
})
const texty = (s: PodobaStitku, i = 0) =>
  prvkyStitku(s, i).filter((p): p is PrvekTextu => p.typ === "text").map((p) => p.text)
const obrazky = (s: PodobaStitku, i = 0) => prvkyStitku(s, i).flatMap((p) => (p.typ === "obrazek" ? [p.klic] : []))
const pages = async (s: PodobaStitku) => (await PDFDocument.load(await generateBlankLabelPdf(s))).getPages()

describe("prázdný štítek — co na něm je", () => {
  it("velikost, Křehké a počet balíků", () => {
    const s = stitek({ fragile: true, parcels: [{ size: "S", weight_kg: null }, { size: "XL", weight_kg: 4.2 }] })
    expect(obrazky(s)).toEqual(["logoAdresa", "kusy", "dum", "krehke", "vaha"])
    expect(texty(s, 0)).toEqual(expect.arrayContaining(["1", "2", "S", "VELIKOST"]))
    expect(texty(s, 0)).not.toContain("4,200")
    expect(texty(s, 1)).toEqual(expect.arrayContaining(["2", "XL", "4,200"]))
    /* Na rozdíl od pošty je Křehké na každém balíku. */
    expect(obrazky(s, 1)).toContain("krehke")
  })
  it("jeden balík bez výběru: žádné 1/1, žádná velikost, žádné Křehké", () => {
    const s = stitek({ parcels: [{ size: null, weight_kg: null }] })
    expect(obrazky(s)).toEqual(["logoAdresa", "dum", "vaha"])
    expect(texty(s)).toEqual(["ODESÍLATEL", "From", "ADRESÁT", "To", "PP: 397 01", "Alex Novak", "Ulice 1", "Praha", "100 00", "Pozn.:"])
  })
  it("Balíkovna má své logo a značku, bez 1/2 a bez Křehkého", () => {
    const s = stitek({ service: "NB", fragile: true, parcels: [{ size: "S", weight_kg: null }, { size: "S", weight_kg: null }] })
    expect(obrazky(s)).toEqual(["logoBalikovna", "posta", "vaha"])
  })
  it("bez odesílatele a bez podací pošty zůstanou jen popisky", () => {
    expect(texty(stitek({ sender: null, postCode: "" }))).toEqual(["ODESÍLATEL", "From", "ADRESÁT", "To", "M", "VELIKOST", "Pozn.:"])
  })
  it("značky se skládají zleva a nevjedou do váhy", () => {
    const s = stitek({ fragile: true, parcels: [{ size: "XL", weight_kg: 1 }, { size: "XL", weight_kg: 1 }] })
    for (const p of prvkyStitku(s, 0)) {
      if (p.typ === "obrazek" && p.klic !== "vaha" && p.klic !== "logoAdresa") expect(p.x + p.w).toBeLessThan(235)
    }
  })
  it("místo pro adresáta a pro čárový kód zůstává prázdné", () => {
    for (const p of prvkyStitku(stitek({ fragile: true }), 0)) {
      if (p.typ === "cara") continue
      const vAdrese = p.x > 28.4 && p.y > 221.2 && p.y < 306
      const vKodu = p.y < 170
      expect([p.typ, vAdrese || vKodu]).toEqual([p.typ, false])
    }
  })
  it("náhled zásilky: adresát na adresu a do Balíkovny, čárový kód nikdy", () => {
    const adresat = { name: "Jana Nováková", street: "Těšínská 42", city: "Opava", postal_code: "74601" }
    expect(texty(stitek({ recipient: adresat }))).toEqual(expect.arrayContaining(["Jana Nováková", "Těšínská 42", "Opava", "746 01"]))
    const nb = stitek({ service: "NB", recipient: { name: "Jana Nováková", street: "", city: "Praha 1", postal_code: "10000" } })
    expect(texty(nb)).toEqual(expect.arrayContaining(["Jana Nováková", "Balíkovna", "100 00 Praha 1"]))
    for (const p of prvkyStitku(nb, 0)) if (p.typ !== "cara") expect(p.y).toBeGreaterThan(170)
    /* Firma i jméno: firma tučně nahoře, jméno pod ní, nic se nepřekrývá. */
    for (const service of ["DR", "NB"] as const) {
      const s = stitek({ service, recipient: { ...adresat, name: "Rodinná firma", person: "Jana Nováková" } })
      const radky = prvkyStitku(s, 0).filter((p): p is PrvekTextu => p.typ === "text" && p.x === 34.04 && p.y < 306)
      expect(radky[0]).toMatchObject({ text: "Rodinná firma", bold: true })
      expect(radky[1]).toMatchObject({ text: "Jana Nováková", bold: false })
      expect(new Set(radky.map((r) => r.y)).size).toBe(radky.length)
      expect(radky[0].y).toBeLessThan(306)
    }
  })
  it("dobírka: značka jen na prvním balíku a jen na adresu, značky se vejdou před váhu", () => {
    const s = stitek({ fragile: true, cod: 1500, parcels: [{ size: "XL", weight_kg: 1 }, { size: "XL", weight_kg: 1 }] })
    expect(obrazky(s, 0)).toEqual(["logoAdresa", "dobirka", "kusy", "dum", "krehke", "vaha"])
    expect(texty(s, 0)).toContain("=1500")
    expect(obrazky(s, 1)).not.toContain("dobirka")
    expect(obrazky(stitek({ service: "NB", cod: 1500 }))).not.toContain("dobirka")
    for (const p of prvkyStitku(s, 0)) {
      if (p.typ === "obrazek" && p.klic !== "vaha" && p.klic !== "logoAdresa") expect(p.x + p.w).toBeLessThan(235)
      if (p.typ === "text" && p.text === "XL") expect(p.x).toBeLessThan(225)
    }
  })
  it("adresa odesílatele po řádcích jako u pošty, PSČ a váha", () => {
    expect(radkyOdesilatele(sender)).toEqual(["Alex Novak", "Ulice 1", "Praha", "100 00"])
    expect(radkyOdesilatele({ name: "", address: "" })).toEqual([])
    expect(pscSMezerou("74601")).toBe("746 01")
    expect(pscSMezerou("SW1A 1AA")).toBe("SW1A 1AA")
    expect(vahaNaStitku(4.2)).toBe("4,200")
    expect(vahaNaStitku(null)).toBe("")
  })
})

describe("prázdný štítek — PDF", () => {
  const pet = Array.from({ length: 5 }, () => ({ size: "S" as const, weight_kg: 1 }))
  it("strana na balík, velikost jako štítek pošty", async () => {
    const a6 = await pages(stitek({ parcels: pet }))
    expect(a6.length).toBe(5)
    expect([Math.round(a6[0].getWidth()), Math.round(a6[0].getHeight())]).toEqual([298, 420])
  })
  it("vykreslí všechny podoby i dlouhého odesílatele s diakritikou", async () => {
    const dlouhy = { name: "Zahradnictví a květinářství U Zlatého slunce s.r.o. — Ťuňťa Ďábelská Žlutoučká", address: "Ulice Příšerně dlouhého jména 1234/56" }
    for (const service of ["DR", "NB"] as const) {
      for (const size of ["S", "M", "L", "XL", null] as const) {
        expect((await pages(stitek({ service, fragile: true, sender: dlouhy, parcels: [{ size, weight_kg: 12.5 }] }))).length).toBe(1)
      }
    }
  })
  it("nic není povinné, jen aspoň jeden balík a nejvýš 20", () => {
    expect(BlankLabelSchema.parse({ parcels: [{}] })).toEqual({
      service: "DR",
      parcels: [{ size: null, weight_kg: null }],
      fragile: false,
    })
    expect(BlankLabelSchema.safeParse({ parcels: [] }).success).toBe(false)
    expect(BlankLabelSchema.safeParse({ parcels: Array.from({ length: 21 }, () => ({})) }).success).toBe(false)
    expect(nazevPrazdneho({ service: "NB", parcels: [{ size: null, weight_kg: null }] })).toBe("Prazdny-stitek-Balikovna.pdf")
  })
})

describe("/admin/shipping-labels/blank", () => {
  const run = async (handler: any, body?: unknown) => {
    const res: any = { json: (value: unknown) => { res.value = value } }
    await handler({ body, scope: { resolve: () => ({}) } }, res)
    return res.value
  }
  const puvodni = process.env.BALIKOVNA_API_POST_CODE
  afterEach(() => {
    if (puvodni === undefined) delete process.env.BALIKOVNA_API_POST_CODE
    else process.env.BALIKOVNA_API_POST_CODE = puvodni
  })

  it("podací pošta z nastavení, i prázdná", () => {
    process.env.BALIKOVNA_API_POST_CODE = " 39701 "
    expect(postCodeOf()).toBe("39701")
    delete process.env.BALIKOVNA_API_POST_CODE
    expect(postCodeOf()).toBe("")
  })
  it("vrátí PDF se stranou na balík", async () => {
    const stitek = await run(POST, { parcels: [{ size: "S" }, { size: "M", weight_kg: 2 }], fragile: true })
    expect(stitek.filename).toBe("Prazdny-stitek-Na-adresu-2-ks.pdf")
    expect((await PDFDocument.load(Buffer.from(stitek.pdf_base64, "base64"))).getPageCount()).toBe(2)
  })
  it("chyba ve formuláři je česky a PDF nevznikne", async () => {
    await expect(run(POST, { parcels: [{ weight_kg: 51 }] })).rejects.toThrow("mezi 0 a 50 kg")
    await expect(run(POST, { parcels: Array.from({ length: 21 }, () => ({})) })).rejects.toThrow("nejvýš 20")
  })
})

it("prázdný štítek nesahá na spojení s Českou poštou", () => {
  const src = join(__dirname, "..", "..")
  const soubory = [
    "api/admin/shipping-labels/blank/route.ts",
    "lib/shipping-label/blank-pdf.ts",
    "lib/shipping-label/blank-layout.ts",
    "lib/shipping-label/blank-images.ts",
    "lib/shipping-label/sender.ts",
  ]
  for (const soubor of soubory) {
    const importy = [...readFileSync(join(src, soubor), "utf8").matchAll(/from "([^"]+)"/g)].map((m) => m[1])
    expect(importy.filter((i) => /ceskaPosta|\/modules\/|\/submit|\/input/.test(i))).toEqual([])
  }
})
