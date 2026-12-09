import {
  CUSTOMER_PHOTO_MAX_BYTES,
  decodeCustomerPhoto,
  getCustomerPhoto,
  removeCustomerPhoto,
  setCustomerPhoto,
  sniffImage,
  type CustomerPhotoDeps,
} from "../customer-photo"

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)])
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32),
])
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WEBP"),
  Buffer.alloc(16),
])
const b64 = (bytes: Buffer) => bytes.toString("base64")

/** Paměťová náhrada modulu a úložiště. */
const memory = () => {
  const rows: any[] = []
  const stored = new Set<string>()
  const sent: any[] = []
  let n = 0
  const fail = { row: false, remove: false }
  const deps: CustomerPhotoDeps = {
    store: {
      listCustomerPhotos: async ({ customer_id }) => rows.filter((r) => r.customer_id === customer_id),
      createCustomerPhotos: async (data) => {
        if (fail.row) throw new Error("db")
        const row = { id: `p${++n}`, ...data }
        rows.push(row)
        return row
      },
      updateCustomerPhotos: async (data) => {
        if (fail.row) throw new Error("db")
        return Object.assign(rows.find((r) => r.id === data.id), data)
      },
      deleteCustomerPhotos: async (ids: string[]) => {
        for (const id of ids) rows.splice(rows.findIndex((r) => r.id === id), 1)
      },
    },
    files: {
      createFiles: async ([file]: any[]) => {
        const id = `f${++n}`
        stored.add(id)
        sent.push(file)
        return [{ id, url: `https://media.test/${id}` }]
      },
      deleteFiles: async (ids: string[]) => {
        if (fail.remove) throw new Error("storage")
        ids.forEach((id) => stored.delete(id))
      },
    },
  }
  return { deps, rows, stored, sent, fail }
}

describe("profilová fotka — kontrola souboru", () => {
  it("typ pozná z obsahu", () => {
    expect(sniffImage(JPEG)?.mime).toBe("image/jpeg")
    expect(sniffImage(PNG)?.mime).toBe("image/png")
    expect(sniffImage(WEBP)?.mime).toBe("image/webp")
  })

  it("vydávané za obrázek, prázdné a velké odmítne", () => {
    const html = `data:image/jpeg;base64,${b64(Buffer.from("<svg onload=alert(1)></svg>"))}`
    expect(() => decodeCustomerPhoto(html)).toThrow("JPG, PNG nebo WEBP")
    expect(() => decodeCustomerPhoto("")).toThrow("Vyberte prosím fotku")
    expect(() => decodeCustomerPhoto(undefined)).toThrow("Vyberte prosím fotku")
    expect(() => decodeCustomerPhoto({ a: 1 })).toThrow("Vyberte prosím fotku")
    const big = Buffer.concat([JPEG, Buffer.alloc(CUSTOMER_PHOTO_MAX_BYTES)])
    expect(() => decodeCustomerPhoto(b64(big))).toThrow("příliš velká")
  })

  it("předponě data: nevěří, jen ji snese", () => {
    expect(decodeCustomerPhoto(`data:image/png;base64,${b64(JPEG)}`).mime).toBe("image/jpeg")
  })
})

describe("profilová fotka — uložení", () => {
  it("první fotka se uloží bez jména zákazníka v souboru", async () => {
    const m = memory()
    const photo = await setCustomerPhoto(m.deps, "cus_1", b64(JPEG))
    expect(photo?.url).toBe("https://media.test/f1")
    expect(m.sent[0]).toMatchObject({ filename: "profil.jpg", mimeType: "image/jpeg" })
    expect((await getCustomerPhoto(m.deps, "cus_1"))?.url).toBe(photo?.url)
    expect(await getCustomerPhoto(m.deps, "cus_2")).toBeNull()
  })

  it("výměna nechá jeden řádek a smaže starý soubor", async () => {
    const m = memory()
    await setCustomerPhoto(m.deps, "cus_1", b64(JPEG))
    const [first] = [...m.stored]
    const photo = await setCustomerPhoto(m.deps, "cus_1", b64(PNG))
    expect(m.rows).toHaveLength(1)
    expect(m.stored.has(first)).toBe(false)
    expect(m.stored.size).toBe(1)
    expect(photo?.url).toBe(m.rows[0].url)
  })

  it("když zápis do databáze selže, nový soubor se uklidí a stará fotka platí", async () => {
    const m = memory()
    const before = await setCustomerPhoto(m.deps, "cus_1", b64(JPEG))
    m.fail.row = true
    await expect(setCustomerPhoto(m.deps, "cus_1", b64(PNG))).rejects.toThrow("db")
    expect(m.stored.size).toBe(1)
    expect((await getCustomerPhoto(m.deps, "cus_1"))?.url).toBe(before?.url)
  })

  it("nepovedené smazání starého souboru výměnu nezastaví", async () => {
    const m = memory()
    await setCustomerPhoto(m.deps, "cus_1", b64(JPEG))
    m.fail.remove = true
    const photo = await setCustomerPhoto(m.deps, "cus_1", b64(PNG))
    expect(m.rows[0].url).toBe(photo?.url)
  })
})

describe("profilová fotka — smazání", () => {
  it("smaže soubor i řádek a cizí nechá", async () => {
    const m = memory()
    await setCustomerPhoto(m.deps, "cus_1", b64(JPEG))
    await setCustomerPhoto(m.deps, "cus_2", b64(JPEG))
    expect(await removeCustomerPhoto(m.deps, "cus_1")).toBe(true)
    expect(m.rows.map((r) => r.customer_id)).toEqual(["cus_2"])
    expect(m.stored.size).toBe(1)
    expect(await removeCustomerPhoto(m.deps, "cus_1")).toBe(false)
  })

  it("když úložiště selže, řádek zůstane a jde to zopakovat", async () => {
    const m = memory()
    await setCustomerPhoto(m.deps, "cus_1", b64(JPEG))
    m.fail.remove = true
    await expect(removeCustomerPhoto(m.deps, "cus_1")).rejects.toThrow("storage")
    expect(m.rows).toHaveLength(1)
    m.fail.remove = false
    expect(await removeCustomerPhoto(m.deps, "cus_1")).toBe(true)
  })
})
