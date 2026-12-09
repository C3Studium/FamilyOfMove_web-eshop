const signer = jest.fn(async (key: string, ttl: number) => `https://r2.example/p/${key}?ttl=${ttl}`)
let enabled = true

jest.mock("../private-files", () => ({
  ...jest.requireActual("../private-files"),
  privateStorageFromEnv: () => (enabled ? { signer, bucket: "eshop-private" } : { signer: null, bucket: null }),
}))

import { privateFileUrl } from "../private-files"
import { signPrivateFilesInStoreResponses } from "../private-files-middleware"

const run = async (path: string, body: unknown) => {
  const sent: unknown[] = []
  const res: any = { json: (value: unknown) => (sent.push(value), res) }
  const next = jest.fn()
  signPrivateFilesInStoreResponses({ path, originalUrl: path } as any, res, next)
  expect(next).toHaveBeenCalledWith()
  res.json(body)
  await new Promise((resolve) => setImmediate(resolve))
  return sent[0] as any
}

/** Obchod nikdy nevrátí adresu soukromého dokladu — jen odkaz s platností na den. */
describe("podepsání soukromých dokladů v odpovědích obchodu", () => {
  const doc = privateFileUrl("https://admin.eshop.example", "faktury/f-7.pdf")

  beforeEach(() => {
    enabled = true
    signer.mockClear()
  })

  it("adresu dokladu v odpovědi nahradí podepsaným odkazem na 24 h", async () => {
    const out = await run("/store/courses/reservations/res_1", { reservation: { invoice_pdf_url: doc, name: "Jana" } })
    expect(out.reservation.invoice_pdf_url).toBe("https://r2.example/p/faktury/f-7.pdf?ttl=86400")
    expect(out.reservation.name).toBe("Jana")
  })

  it("odpověď bez dokladů projde beze změny a bez podepisování", async () => {
    const body = { order: { id: "o_1", total: 900 } }
    expect(await run("/store/orders/o_1/progress", body)).toBe(body)
    expect(signer).not.toHaveBeenCalled()
  })

  it("katalog se vůbec neprochází (rychlost)", async () => {
    const body = { products: [{ thumbnail: doc }] }
    expect(await run("/store/products", body)).toBe(body)
    expect(signer).not.toHaveBeenCalled()
  })

  it("bez soukromého úložiště se nic nemění", async () => {
    enabled = false
    const body = { url: doc }
    expect(await run("/store/orders/o_1/documents", body)).toBe(body)
  })
})
