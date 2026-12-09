/**
 * `POST /admin/shipping-labels` — podání u pošty je nevratné, takže se tu hlídá,
 * že jedno vyplnění formuláře podá zásilku NEJVÝŠ jednou a že se stav po
 * výpadku nezahodí. Pošta i databáze jsou náhrady v paměti.
 */
const submit = jest.fn()
jest.mock("../shipping-label/submit", () => ({
  ...jest.requireActual("../shipping-label/submit"),
  submitShippingLabel: (...args: unknown[]) => submit(...args),
}))
const mail = jest.fn()
jest.mock("../customer-email", () => ({
  ...jest.requireActual("../customer-email"),
  sendCustomerEmail: (...args: unknown[]) => mail(...args),
}))
jest.mock("../merchant-settings", () => ({
  getLegalFacts: async () => ({ facts: { "seller.name": "Alex Novak", "seller.address": "Ulice 1", "seller.phone": "+420", "seller.email": "info@eshop.example" } }),
}))

import { GET as DETAIL } from "../../api/admin/shipping-labels/[id]/route"
import { GET, POST } from "../../api/admin/shipping-labels/route"

const CP = ["URL", "TOKEN", "SECRET", "CUSTOMER_ID", "POST_CODE", "LOCATION_NUMBER"].map((k) => `BALIKOVNA_API_${k}`)

const makeService = () => {
  const rows: any[] = []
  return {
    rows,
    listShippingLabels: async (filter: any) =>
      rows.filter((r) => !filter.request_key || r.request_key === filter.request_key),
    createShippingLabels: async (data: any) => {
      if (rows.some((r) => r.request_key === data.request_key)) throw new Error("unique violation")
      const row = { id: `sl_${rows.length + 1}`, parcel_codes: null, label_pdf_base64: null, error: null, created_at: new Date(), ...data }
      rows.push(row)
      return { ...row }
    },
    updateShippingLabels: async (data: any) => Object.assign(rows.find((r) => r.id === data.id), data),
    retrieveShippingLabel: async (id: string) => rows.find((r) => r.id === id),
  }
}

const body = (over: Record<string, unknown> = {}) => ({
  request_key: "klic-0001",
  recipient: { name: "Jana Nováková", street: "Těšínská 42", city: "Opava", postal_code: "74601", phone: "603123456" },
  parcels: [{ weight_kg: 4.2, size: "M" }],
  ...over,
})

const run = async (handler: any, service: any, req: Record<string, unknown> = {}) => {
  const res: any = { json: jest.fn((value) => { res.value = value }) }
  await handler(
    {
      auth_context: { actor_id: "user_1" },
      params: {},
      scope: { resolve: (key: string) => (key === "shippingLabel" ? service : { info: () => undefined, error: () => undefined, warn: () => undefined }) },
      ...req,
    },
    res
  )
  return res.value
}

describe("POST /admin/shipping-labels", () => {
  const env = { ...process.env }
  beforeEach(() => {
    submit.mockReset().mockResolvedValue({ state: "done", codes: ["DR1U"], pdf: "UERG", error: null })
    mail.mockReset().mockResolvedValue(true)
    for (const key of CP) process.env[key] = "1"
  })
  afterAll(() => {
    process.env = env
  })

  it("podá, uloží číslo i štítek", async () => {
    const service = makeService()
    const { label } = await run(POST, service, { body: body() })
    expect(label).toMatchObject({ state: "done", parcel_codes: ["DR1U"], pdf_base64: "UERG", title: "Jana Nováková, Opava" })
    expect(service.rows[0]).toMatchObject({ kind: "post", state: "done", label_pdf_base64: "UERG", created_by: "user_1" })
  })

  it("stejný klíč podruhé nic nepodá a vrátí totéž", async () => {
    const service = makeService()
    const first = await run(POST, service, { body: body() })
    const second = await run(POST, service, { body: body() })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(second.label.id).toBe(first.label.id)
    expect(service.rows).toHaveLength(1)
  })

  it("souběžný dvojklik podá jednou", async () => {
    const service = makeService()
    let release: () => void = () => undefined
    submit.mockImplementation(() => new Promise((ok) => { release = () => ok({ state: "done", codes: ["DR1U"], pdf: "UERG", error: null }) }))
    const first = run(POST, service, { body: body() })
    await new Promise((ok) => setTimeout(ok, 5))
    await expect(run(POST, service, { body: body() })).rejects.toThrow("právě vytváří")
    release()
    expect((await first).label.state).toBe("done")
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it("výpadek se uloží jako „neví se“ a stejný klíč znovu nepodá", async () => {
    const service = makeService()
    submit.mockResolvedValue({ state: "unknown", error: "Není jisté" })
    const first = await run(POST, service, { body: body() })
    expect(first.label).toMatchObject({ state: "unknown", error: "Není jisté", pdf_base64: null })
    await run(POST, service, { body: body() })
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it("odmítnutí pošty se uloží a nový klíč smí znovu", async () => {
    const service = makeService()
    submit.mockResolvedValueOnce({ state: "failed", error: "Česká pošta zásilku nepřijala" })
    expect((await run(POST, service, { body: body() })).label.state).toBe("failed")
    expect((await run(POST, service, { body: body({ request_key: "klic-0002" }) })).label.state).toBe("done")
    expect(submit).toHaveBeenCalledTimes(2)
  })

  it("bez přístupů ani s chybou ve formuláři nic nevznikne", async () => {
    const service = makeService()
    await expect(run(POST, service, { body: body({ parcels: [{}] }) })).rejects.toThrow("váhu")
    for (const key of CP) delete process.env[key]
    await expect(run(POST, service, { body: body() })).rejects.toThrow("přístupy")
    expect(service.rows).toHaveLength(0)
    expect(submit).not.toHaveBeenCalled()
  })

  const sEmailem = { recipient: { ...body().recipient, email: "jana@example.com" } }

  it("po zapsání odejde příjemci jeden e-mail s číslem a kam jde", async () => {
    const service = makeService()
    const prvni = await run(POST, service, { body: body({ ...sEmailem, cod_amount: 1500 }) })
    expect(prvni.email_sent).toBe(true)
    await run(POST, service, { body: body({ ...sEmailem, cod_amount: 1500 }) })
    expect(mail).toHaveBeenCalledTimes(1)
    expect(mail.mock.calls[0][1]).toMatchObject({
      template: "parcel-registered",
      to: "jana@example.com",
      key: "shipping-label:sl_1",
      locale: "cs",
      data: { customerName: "Jana Nováková", parcelCodes: ["DR1U"], deliveryTo: "Těšínská 42, 746 01 Opava" },
    })
    expect(mail.mock.calls[0][1].data.codAmount.replace(/\s/g, " ")).toBe("1 500 Kč")
    expect(prvni.label.cod_vs).toMatch(/^9\d{9}$/)
    expect(submit.mock.calls[0][0].cod_vs).toBe(prvni.label.cod_vs)
  })

  it("bez e-mailu ani po odmítnutí se nic neposílá; výpadek e-mailu štítek nezahodí", async () => {
    expect((await run(POST, makeService(), { body: body() })).email_sent).toBe(false)
    submit.mockResolvedValueOnce({ state: "failed", error: "ne" })
    await run(POST, makeService(), { body: body(sEmailem) })
    expect(mail).not.toHaveBeenCalled()
    mail.mockRejectedValue(new Error("Resend"))
    const { label, email_sent } = await run(POST, makeService(), { body: body(sEmailem) })
    expect(label.state).toBe("done")
    expect(email_sent).toBe(false)
  })

  it("variabilní symbol si formulář vymyslet nemůže", async () => {
    await run(POST, makeService(), { body: body({ cod_vs: "0000000096" }) })
    expect(submit.mock.calls[0][0].cod_vs).toBeNull()
  })

  it("seznam nenese PDF", async () => {
    const service = makeService()
    await run(POST, service, { body: body() })
    const list = await run(GET, service)
    expect(list.labels[0]).not.toHaveProperty("pdf_base64")
    expect(list).toMatchObject({ credentials_ready: true, sender: { name: "Alex Novak" }, post_code: "1" })
    /* Osobní údaje příjemce seznam nevrací, jen popis. */
    expect(JSON.stringify(list.labels)).not.toContain("603123456")
  })

  it("štítek jde kdykoli znovu načíst i s PDF", async () => {
    const service = makeService()
    await run(POST, service, { body: body() })
    const { label } = await run(DETAIL, service, { params: { id: "sl_1" } })
    expect(label).toMatchObject({ pdf_base64: "UERG", filename: "Stitek-jana-novakova-DR1U.pdf" })
  })
})
