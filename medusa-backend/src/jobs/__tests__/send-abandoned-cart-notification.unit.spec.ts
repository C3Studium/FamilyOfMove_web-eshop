jest.mock("../../workflows/send-abandoned-carts", () => ({
  sendAbandonedCartsWorkflow: jest.fn(() => ({ run: jest.fn() })),
}))

import { abandonedCartJob, config } from "../send-abandoned-cart-notification"

/**
 * Bez Redisu (lokální vývoj, sandbox) plánuje Medusa úlohy přes setTimeout.
 * Rozvrh se vzdáleným termínem („29. února") se do něj nevejde, přeteče na
 * 1 ms a úloha pak běží pořád dokola. Vypnutí proto patří do úlohy, ne do
 * rozvrhu.
 */
describe("abandoned-cart-notification", () => {
  const container = (graph = jest.fn().mockResolvedValue({ data: [], metadata: { count: 0 } })) => ({
    graph,
    resolve: (key: string) => (key === "query" ? { graph } : { info: jest.fn(), error: jest.fn() }),
  })

  const before = process.env.ABANDONED_CART_EMAILS
  afterEach(() => {
    if (before === undefined) delete process.env.ABANDONED_CART_EMAILS
    else process.env.ABANDONED_CART_EMAILS = before
  })

  it("runs at least once a day — no far-off date that overflows setTimeout", () => {
    const [, , dayOfMonth, month, dayOfWeek] = config.schedule.split(" ")
    expect([dayOfMonth, month, dayOfWeek]).toEqual(["*", "*", "*"])
  })

  it("switched off by default: does not even look at carts", async () => {
    delete process.env.ABANDONED_CART_EMAILS
    const c = container()
    await abandonedCartJob(c as any)
    expect(c.graph).not.toHaveBeenCalled()
  })

  it("ABANDONED_CART_EMAILS=1 turns it on", async () => {
    process.env.ABANDONED_CART_EMAILS = "1"
    const c = container()
    await abandonedCartJob(c as any)
    expect(c.graph).toHaveBeenCalledTimes(1)
  })
})
