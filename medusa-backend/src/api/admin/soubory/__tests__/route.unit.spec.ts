const signer = jest.fn(async (key: string, ttl: number) => `https://r2.example/eshop-private/${key}?ttl=${ttl}`)
let enabled = true

jest.mock("../../../../lib/private-files", () => ({
  ...jest.requireActual("../../../../lib/private-files"),
  privateStorageFromEnv: () => (enabled ? { signer, bucket: "eshop-private" } : { signer: null, bucket: null }),
}))

import { GET } from "../route"

const response = () => {
  const res: any = { statusCode: 200, headers: {} as Record<string, string> }
  res.status = jest.fn((code: number) => ((res.statusCode = code), res))
  res.json = jest.fn((body: unknown) => ((res.body = body), res))
  res.setHeader = jest.fn((name: string, value: string) => ((res.headers[name.toLowerCase()] = value), res))
  res.redirect = jest.fn((code: number, url: string) => ((res.statusCode = code), (res.location = url), res))
  return res
}

/**
 * Otevření soukromého dokladu z administrace: přihlášení hlídá Medusa (/admin/*),
 * tady se jen ověří klíč a přesměruje na podepsaný odkaz na pár minut.
 */
describe("GET /admin/soubory", () => {
  beforeEach(() => {
    enabled = true
    signer.mockClear()
  })

  it("přesměruje na podepsaný odkaz s krátkou platností a bez kešování", async () => {
    const res = response()
    await GET({ query: { klic: "orders/o1/stitek.pdf" } } as any, res)
    expect(res.statusCode).toBe(302)
    expect(res.location).toBe("https://r2.example/eshop-private/orders/o1/stitek.pdf?ttl=300")
    expect(res.headers["cache-control"]).toBe("private, no-store")
  })

  it("odmítne klíč, který by vylezl ze složky, nebo žádný", async () => {
    for (const klic of ["../tajne", "/abs", "", undefined]) {
      const res = response()
      await GET({ query: { klic } } as any, res)
      expect(res.statusCode).toBe(400)
    }
    expect(signer).not.toHaveBeenCalled()
  })

  it("bez soukromého úložiště řekne, že není nastavené", async () => {
    enabled = false
    const res = response()
    await GET({ query: { klic: "stitek.pdf" } } as any, res)
    expect(res.statusCode).toBe(404)
  })
})
