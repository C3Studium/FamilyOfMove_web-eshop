const clients: any[] = []

jest.mock("minio", () => ({
  Client: jest.fn().mockImplementation((options: any) => {
    const client = {
      options,
      bucketExists: jest.fn().mockResolvedValue(true),
      makeBucket: jest.fn(),
      setBucketPolicy: jest.fn().mockResolvedValue(undefined),
      putObject: jest.fn().mockResolvedValue({}),
      removeObject: jest.fn().mockResolvedValue(undefined),
      statObject: jest.fn().mockResolvedValue({ size: 1 }),
    }
    clients.push(client)
    return client
  }),
}))

import MinioFileProviderService from "../service"

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as any
const file = {
  filename: "Dárkový poukaz.JPG",
  mimeType: "image/jpeg",
  content: Buffer.from("obrázek").toString("base64"),
} as any

beforeEach(() => {
  clients.length = 0
})

describe("minio-file provider", () => {
  it("keeps the MinIO behaviour: bucket in the path, public-read ACL, bucket managed", async () => {
    const service = new MinioFileProviderService({ logger }, {
      endPoint: "bucket.eshop.example",
      accessKey: "a",
      secretKey: "b",
    })
    const result = await service.upload(file)
    const client = clients[0]

    expect(result.url).toMatch(
      /^https:\/\/bucket\.eshop\.example\/medusa-media\/darkovy-poukaz-[0-9A-Z]{26}\.jpg$/
    )
    expect(client.putObject.mock.calls[0][4]).toHaveProperty("x-amz-acl", "public-read")
    expect(client.bucketExists).toHaveBeenCalledWith("medusa-media")
    expect(client.options.region).toBeUndefined()
  })

  it("talks to R2: public domain without the bucket, no ACL, bucket left alone", async () => {
    const service = new MinioFileProviderService({ logger }, {
      endPoint: "https://abc123.eu.r2.cloudflarestorage.com/",
      accessKey: "a",
      secretKey: "b",
      bucket: "eshop-media",
      region: "auto",
      publicUrl: "https://media.eshop.example/",
    })
    const result = await service.upload(file)
    const client = clients[0]

    expect(client.options.endPoint).toBe("abc123.eu.r2.cloudflarestorage.com")
    expect(client.options.region).toBe("auto")
    expect(result.url).toMatch(
      /^https:\/\/media\.eshop\.example\/darkovy-poukaz-[0-9A-Z]{26}\.jpg$/
    )
    expect(result.key).toBe(result.url.split("/").pop())
    expect(client.putObject.mock.calls[0][0]).toBe("eshop-media")
    expect(client.putObject.mock.calls[0][4]).not.toHaveProperty("x-amz-acl")
    expect(client.bucketExists).not.toHaveBeenCalled()
    expect(client.setBucketPolicy).not.toHaveBeenCalled()
  })

  it("a bare host or https:// stays on 443 over TLS", () => {
    for (const endPoint of ["bucket.eshop.example", "https://bucket.eshop.example/"]) {
      new MinioFileProviderService({ logger }, { endPoint, accessKey: "a", secretKey: "b" })
    }
    for (const client of clients) {
      expect(client.options).toMatchObject({ endPoint: "bucket.eshop.example", port: 443, useSSL: true })
    }
  })

  it("talks to the local R2 (local/) over plain http on its own port", async () => {
    const service = new MinioFileProviderService({ logger }, {
      endPoint: "http://127.0.0.1:9900",
      accessKey: "a",
      secretKey: "b",
      bucket: "eshop-media",
      region: "auto",
      publicUrl: "http://127.0.0.1:9900/eshop-media",
    })
    const result = await service.upload(file)

    expect(clients[0].options).toMatchObject({ endPoint: "127.0.0.1", port: 9900, useSSL: false })
    expect(result.url).toMatch(
      /^http:\/\/127\.0\.0\.1:9900\/eshop-media\/darkovy-poukaz-[0-9A-Z]{26}\.jpg$/
    )
  })

  it("deletes what Medusa 2.18 passes: an array of files, or a single one", async () => {
    const service = new MinioFileProviderService({ logger }, {
      endPoint: "abc123.eu.r2.cloudflarestorage.com",
      accessKey: "a",
      secretKey: "b",
      bucket: "eshop-media",
      region: "auto",
      publicUrl: "https://media.eshop.example",
    })
    const client = clients[0]

    // fileModuleService.deleteFiles(ids) → provider.delete(ids.map(id => ({ fileKey: id })))
    await service.delete([{ fileKey: "profil-1.jpg" }, { fileKey: "orders/o1/doklad.pdf" }] as any)
    await service.delete({ fileKey: "jeden.jpg" })

    expect(client.removeObject.mock.calls).toEqual([
      ["eshop-media", "profil-1.jpg"],
      ["eshop-media", "orders/o1/doklad.pdf"],
      ["eshop-media", "jeden.jpg"],
    ])
    await expect(service.delete([] as any)).resolves.toBeUndefined()
    await expect(service.delete([{ fileKey: "" }] as any)).rejects.toThrow("No file key provided")
  })

  it("own MinIO over http keeps scheme and port in the file address", async () => {
    const service = new MinioFileProviderService({ logger }, {
      endPoint: "http://localhost:9010",
      accessKey: "a",
      secretKey: "b",
    })
    const result = await service.upload(file)

    expect(clients[0].options).toMatchObject({ endPoint: "localhost", port: 9010, useSSL: false })
    expect(result.url).toMatch(/^http:\/\/localhost:9010\/medusa-media\/darkovy-poukaz-/)
  })

  describe("soukromé doklady (privateBucket)", () => {
    const r2 = {
      endPoint: "abc123.eu.r2.cloudflarestorage.com",
      accessKey: "a",
      secretKey: "b",
      bucket: "eshop-media",
      region: "auto",
      publicUrl: "https://media.eshop.example",
    }
    const privateOptions = { ...r2, privateBucket: "eshop-private", privateUrlBase: "https://admin.eshop.example/" }

    it("access private jde do soukromého bucketu, adresa vede na backend", async () => {
      const service = new MinioFileProviderService({ logger }, privateOptions)
      const result = await service.upload({ ...file, filename: "Faktura 7.pdf", mimeType: "application/pdf", access: "private" })
      const client = clients[0]

      expect(client.putObject.mock.calls[0][0]).toBe("eshop-private")
      const storedKey = client.putObject.mock.calls[0][1]
      expect(storedKey).toMatch(/^faktura-7-[0-9A-Z]{26}\.pdf$/)
      expect(result.key).toBe(`private/${storedKey}`)
      expect(result.url).toBe(`https://admin.eshop.example/admin/soubory?klic=${storedKey}`)
    })

    it("veřejný soubor (fotka výrobku) zůstává na veřejné doméně", async () => {
      const service = new MinioFileProviderService({ logger }, privateOptions)
      const result = await service.upload({ ...file, access: "public" })
      expect(clients[0].putObject.mock.calls[0][0]).toBe("eshop-media")
      expect(result.url).toMatch(/^https:\/\/media\.eshop\.example\//)
    })

    it("bez privateBucket se access private chová jako dřív (veřejně)", async () => {
      const service = new MinioFileProviderService({ logger }, r2)
      const result = await service.upload({ ...file, access: "private" })
      expect(clients[0].putObject.mock.calls[0][0]).toBe("eshop-media")
      expect(result.url).toMatch(/^https:\/\/media\.eshop\.example\//)
    })

    it("pevný klíč (doklady k objednávce) umí soukromou cestu", async () => {
      const service = new MinioFileProviderService({ logger }, privateOptions)
      const client = clients[0]
      const put = await service.putObjectAtKey("orders/o1/potvrzeni.pdf", new Uint8Array([1]), "application/pdf", { access: "private" })
      expect(client.putObject.mock.calls[0][0]).toBe("eshop-private")
      expect(put.url).toBe("https://admin.eshop.example/admin/soubory?klic=orders%2Fo1%2Fpotvrzeni.pdf")
      expect(service.urlForKey("orders/o1/potvrzeni.pdf", { access: "private" })).toBe(put.url)
      await service.objectExistsAtKey("orders/o1/potvrzeni.pdf", { access: "private" })
      expect(client.statObject).toHaveBeenLastCalledWith("eshop-private", "orders/o1/potvrzeni.pdf")
      expect(service.publicUrlForKey("orders/o1/potvrzeni.pdf")).toBe("https://media.eshop.example/orders/o1/potvrzeni.pdf")
    })

    it("mazání podle předpony klíče míří do správného bucketu", async () => {
      const service = new MinioFileProviderService({ logger }, privateOptions)
      await service.delete([{ fileKey: "private/faktura.pdf" }, { fileKey: "miska.jpg" }] as any)
      expect(clients[0].removeObject.mock.calls).toEqual([
        ["eshop-private", "faktura.pdf"],
        ["eshop-media", "miska.jpg"],
      ])
    })
  })
})
