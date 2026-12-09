const signer = jest.fn(async (key: string, ttl: number) => `https://abc.r2.cloudflarestorage.com/eshop-private/${key}?X-Amz-Expires=${ttl}`)

jest.mock("../../../lib/private-files", () => ({
  ...jest.requireActual("../../../lib/private-files"),
  privateStorageFromEnv: () => ({ signer, bucket: "eshop-private" }),
}))

import * as neorezavat from "../neorezavat"

jest.mock("../neorezavat", () => {
  const actual = jest.requireActual("../neorezavat")
  return { ...actual, vykresliEmail: jest.fn(actual.vykresliEmail) }
})

import ResendNotificationProviderService from "../service"
import { privateFileUrl } from "../../../lib/private-files"

/**
 * Soukromý doklad v e-mailu: příloha i odkaz v textu jdou ven jako podepsaný
 * odkaz na 7 dní, nikdy jako adresa backendu (ta by zákazníkovi vrátila 401).
 */
describe("e-mail se soukromým dokladem", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
  const invoice = privateFileUrl("https://admin.eshop.example", "faktura-2026-0007.pdf")

  it("příloha i data šablony dostanou podepsaný odkaz", async () => {
    const send = jest.fn().mockResolvedValue({ data: { id: "email_1" }, error: null })
    const service = new ResendNotificationProviderService({ logger } as any, {
      api_key: "re_test",
      from: "Demo Shop <obchod@example.cz>",
    })
    ;(service as any).resendClient = { emails: { send } }
    ;(service as any).loadLegalFacts = async () => null

    await service.send({
      to: "jana@example.cz",
      channel: "email",
      template: "order-placed",
      data: {
        order: { id: "order_1", display_id: 7, currency_code: "czk", items: [], invoice_url: invoice },
        __attachments: [{ filename: "faktura.pdf", url: invoice }],
      },
    } as any)

    const signed = "https://abc.r2.cloudflarestorage.com/eshop-private/faktura-2026-0007.pdf?X-Amz-Expires=604800"
    expect(send.mock.calls[0][0].attachments).toEqual([{ filename: "faktura.pdf", path: signed }])
    const rendered = (neorezavat.vykresliEmail as unknown as jest.Mock).mock.calls[0][0]
    expect(rendered.props.order.invoice_url).toBe(signed)
  })
})
