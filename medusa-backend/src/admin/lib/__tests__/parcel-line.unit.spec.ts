import { parcelLine } from "../parcel-line"

const now = new Date("2026-12-01T09:00:00Z")
const pred = (hodin: number) =>
  new Date(now.getTime() - hodin * 3600 * 1000).toISOString()

describe("parcelLine", () => {
  it("bez sledování nebo jen se štítkem neříká nic", () => {
    expect(parcelLine(null, now)).toBeNull()
    expect(parcelLine({ phase: "label" }, now)).toBeNull()
  })

  it("na cestě", () => {
    expect(parcelLine({ phase: "handed_over" }, now)).toEqual({ text: "na cestě", tone: "plain" })
    expect(parcelLine({ phase: "in_transit" }, now)).toEqual({ text: "na cestě", tone: "plain" })
  })

  it("uložená první den je klidná, po dni se zvýrazní a počítá dny", () => {
    expect(parcelLine({ phase: "stored", stored_at: pred(5) }, now)).toEqual({
      text: "uloženo k vyzvednutí",
      tone: "plain",
    })
    expect(parcelLine({ phase: "stored", stored_at: pred(25) }, now)).toEqual({
      text: "na poště nevyzvednuto 1 den",
      tone: "warn",
    })
    expect(parcelLine({ phase: "stored", stored_at: pred(24 * 3 + 1) }, now)?.text).toBe(
      "na poště nevyzvednuto 3 dny"
    )
    expect(parcelLine({ phase: "stored", stored_at: pred(24 * 6) }, now)?.text).toBe(
      "na poště nevyzvednuto 6 dní"
    )
  })

  it("uložená bez razítka se nezvýrazní", () => {
    expect(parcelLine({ phase: "stored", stored_at: null }, now)?.tone).toBe("plain")
  })

  it("konce", () => {
    expect(parcelLine({ phase: "delivered" }, now)).toEqual({
      text: "převzato zákazníkem",
      tone: "good",
    })
    expect(parcelLine({ phase: "returned" }, now)?.tone).toBe("bad")
    expect(parcelLine({ phase: "problem" }, now)?.tone).toBe("bad")
  })
})
