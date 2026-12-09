import { indexPoints, loadPoints, resetPointsCache, searchPoints } from "../balikovna-points"

/** Hledání výdejního místa Balíkovny (stránka Štítky). Bez sítě. */
const bod = (zip: string, name: string, address: string, subtype: string, municipality_name: string) => ({ zip, name, address, subtype, municipality_name, type: "BALIKOVNY" })
const RAW = [
  bod("39711", "Písek AlzaBox Burketova", "Burketova 287, Václavské Předměstí, 39701, Písek", "BOX", "Písek"),
  bod("39701", "Písek 1", "Žižkova třída 270/2, Budějovické Předměstí, 39701, Písek", "POSTA", "Písek"),
  bod("39770", "Depo Písek 70", "Samoty 1, 39701, Písek", "DEPO", "Písek"),
  bod("39703", "Písek Allwyn Tabák", "Heydukova 164/3, Vnitřní Město, 39701, Písek", "PARTNER", "Písek"),
  bod("25167", "Pyšely", "Písečná 5, 25167, Pyšely", "POSTA", "Pyšely"),
  bod("10000", "Praha 10", "Černokostelecká 2020/20, Strašnice, 10000, Praha 10", "POSTA", "Praha"),
  { zip: "", name: "Bez PSČ" },
  { zip: "12345", name: "" },
]
const places = indexPoints(RAW)
const zips = (q: string) => searchPoints(places, q).map((p) => p.zip)

describe("hledání Balíkovny", () => {
  it("město bez diakritiky: pošta, výdejna, depo, box", () => {
    expect(zips("pisek")).toEqual(["39701", "39703", "39770", "39711"])
    expect(searchPoints(places, "Písek")[0]).toEqual({ zip: "39701", name: "Písek 1", address: "Žižkova třída 270/2, Budějovické Předměstí, 397 01, Písek", kind: "posta" })
  })
  it("PSČ i s mezerou, ulice, víc slov", () => {
    expect(zips("397 01")[0]).toBe("39701")
    expect(zips("39701")[0]).toBe("39701")
    expect(zips("zizkova")).toEqual(["39701"])
    expect(zips("pisek tabak")).toEqual(["39703"])
    expect(zips("xyz")).toEqual([])
  })
  it("krátký dotaz nic nehledá, neúplné body se vynechají, počet je omezený", () => {
    expect(zips("p")).toEqual([])
    expect(places).toHaveLength(6)
    expect(indexPoints(null)).toEqual([])
    expect(searchPoints(places, "pisek", 2)).toHaveLength(2)
  })
})

describe("stažení seznamu", () => {
  const ok = jest.fn(async () => ({ ok: true, json: async () => RAW }))
  beforeEach(() => { resetPointsCache(); ok.mockClear() })
  it("souběžné dotazy stáhnou jednou a drží se 12 hodin", async () => {
    const [a, b] = await Promise.all([loadPoints(ok, 0), loadPoints(ok, 0)])
    expect(a).toBe(b)
    await loadPoints(ok, 11 * 3600_000)
    expect(ok).toHaveBeenCalledTimes(1)
    await loadPoints(ok, 13 * 3600_000)
    expect(ok).toHaveBeenCalledTimes(2)
  })
  it("po výpadku platí starý seznam, bez něj chyba — a příště se zkusí znovu", async () => {
    const pad = jest.fn(async () => { throw new Error("timeout") })
    await expect(loadPoints(pad as never, 0)).rejects.toThrow("timeout")
    await expect(loadPoints(async () => ({ ok: false, status: 503, json: async () => ({}) }), 0)).rejects.toThrow("503")
    expect(await loadPoints(ok, 0)).toHaveLength(6)
    expect(await loadPoints(pad as never, 13 * 3600_000)).toHaveLength(6)
  })
})
