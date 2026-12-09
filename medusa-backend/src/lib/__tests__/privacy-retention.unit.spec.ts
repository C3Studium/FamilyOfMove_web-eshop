import {
  ACCOUNT_NOTICE_DAYS,
  inactiveAccountPlan,
  inquiryDigestsToPurge,
} from "../privacy-retention"

/**
 * Mazání podle lhůt ze Zásad ochrany osobních údajů (právní brief F2):
 * logy 7 dní, poptávky 1 rok (nevznikne-li zakázka), nepoužívané účty 3 roky
 * po upozornění.
 */
const now = new Date("2026-11-29T03:30:00.000Z")
const daysAgo = (days: number) => new Date(now.getTime() - days * 86400000).toISOString()

describe("poptávky po roce", () => {
  it("purges only inquiries older than a year that never became an order", () => {
    const rows = [
      { idempotency_key: "mn:commission-inquiry:aaa", updated_at: daysAgo(400), data: {} },
      { idempotency_key: "mn:commission-inquiry:bbb", updated_at: daysAgo(400), data: { inquiry_order: { order_id: "o1" } } },
      { idempotency_key: "mn:commission-inquiry:ccc", updated_at: daysAgo(300), data: {} },
      { idempotency_key: "mn:something-else:ddd", updated_at: daysAgo(900), data: {} },
    ]
    expect(inquiryDigestsToPurge(rows, now)).toEqual(["aaa"])
  })
})

describe("nepoužívané účty", () => {
  const account = (id: string, created: number, extra: Record<string, unknown> = {}, lastOrder?: number) => ({
    id,
    created_at: daysAgo(created),
    metadata: extra,
    last_order_at: lastOrder === undefined ? null : daysAgo(lastOrder),
  })

  it("warns an account unused for 3 years, leaves younger ones alone", () => {
    const plan = inactiveAccountPlan([account("old", 1200), account("young", 500), account("ordered", 1200, {}, 100)], now)
    expect(plan).toEqual({ notify: ["old"], remove: [], clear: [] })
  })

  it("counts a visit to the account as use", () => {
    const plan = inactiveAccountPlan([account("seen", 1200, { last_seen_at: daysAgo(10) })], now)
    expect(plan).toEqual({ notify: [], remove: [], clear: [] })
  })

  it(`deletes only ${ACCOUNT_NOTICE_DAYS} days after the warning, if nothing happened since`, () => {
    const warned = (days: number, extra: Record<string, unknown> = {}) =>
      account(`w${days}`, 1300, { inactive_notice_at: daysAgo(days), ...extra })
    const plan = inactiveAccountPlan([warned(10), warned(ACCOUNT_NOTICE_DAYS + 1)], now)
    expect(plan).toEqual({ notify: [], remove: [`w${ACCOUNT_NOTICE_DAYS + 1}`], clear: [] })
  })

  it("cancels the warning when the customer came back after it", () => {
    const plan = inactiveAccountPlan(
      [account("back", 1300, { inactive_notice_at: daysAgo(40), last_seen_at: daysAgo(5) })],
      now
    )
    expect(plan).toEqual({ notify: [], remove: [], clear: ["back"] })
  })
})
