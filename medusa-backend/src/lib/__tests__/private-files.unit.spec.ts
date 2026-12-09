import {
  PRIVATE_KEY_PREFIX,
  privateFileUrl,
  privateKeyFromUrl,
  resolvePrivateUrls,
} from "../private-files"

/**
 * Soukromé doklady (štítky, faktury, prezenční listiny, poukazy, fotky
 * reklamací): v databázi leží adresa na náš backend, ven jde jen odkaz
 * s krátkou platností. Veřejné adresy (fotky výrobků) se nemění.
 */
describe("soukromé soubory", () => {
  const base = "https://admin.eshop.example"

  it("adresa dokladu vede na backend a klíč z ní jde zpátky přečíst", () => {
    const url = privateFileUrl(base, "orders/o_1/faktura 7 – č.pdf")
    expect(url).toBe("https://admin.eshop.example/admin/soubory?klic=orders%2Fo_1%2Ffaktura%207%20%E2%80%93%20%C4%8D.pdf")
    expect(privateKeyFromUrl(url)).toBe("orders/o_1/faktura 7 – č.pdf")
  })

  it("klíč pozná i po změně domény backendu, veřejné adresy ignoruje", () => {
    expect(privateKeyFromUrl("http://localhost:9000/admin/soubory?klic=stitek.pdf")).toBe("stitek.pdf")
    expect(privateKeyFromUrl("https://img.eshop.example/miska.jpg")).toBeNull()
    expect(privateKeyFromUrl("https://admin.eshop.example/admin/soubory")).toBeNull()
    expect(privateKeyFromUrl("https://admin.eshop.example/admin/soubory?klic=../x")).toBeNull()
    expect(privateKeyFromUrl("ne adresa")).toBeNull()
    expect(privateKeyFromUrl(null)).toBeNull()
  })

  it("odpověď projde celá: soukromé adresy se podepíšou, ostatní zůstane", async () => {
    const sign = jest.fn(async (key: string, ttl: number) => `https://r2.example/private/${key}?ttl=${ttl}`)
    const input = {
      order: { id: "o_1", label_url: privateFileUrl(base, "stitek.pdf"), thumbnail: "https://img.eshop.example/miska.jpg" },
      photos: [privateFileUrl(base, "foto-1.jpg"), "https://img.eshop.example/a.jpg"],
      total: 1200,
      note: null,
      created_at: new Date("2026-12-02T10:00:00Z"),
    }
    const out = await resolvePrivateUrls(input, 3600, sign)

    expect(out.order.label_url).toBe("https://r2.example/private/stitek.pdf?ttl=3600")
    expect(out.order.thumbnail).toBe("https://img.eshop.example/miska.jpg")
    expect(out.photos).toEqual(["https://r2.example/private/foto-1.jpg?ttl=3600", "https://img.eshop.example/a.jpg"])
    expect(out.total).toBe(1200)
    expect(out.note).toBeNull()
    expect(out.created_at).toEqual(input.created_at)
    expect(input.order.label_url).toContain("/admin/soubory?klic=") // vstup se nemění
    expect(sign).toHaveBeenCalledTimes(2)
  })

  it("bez nastaveného soukromého úložiště nechá adresy, jak jsou", async () => {
    const value = { url: privateFileUrl(base, "x.pdf") }
    await expect(resolvePrivateUrls(value, 60, null)).resolves.toEqual(value)
  })

  it("předpona klíče soukromého souboru je pevná (podle ní se maže ve správném bucketu)", () => {
    expect(PRIVATE_KEY_PREFIX).toBe("private/")
  })
})
