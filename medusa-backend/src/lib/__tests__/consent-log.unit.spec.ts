import { consentRecordFrom } from "../consent-log"

/** Záznam o volbě v liště cookies (právní brief E5). */
describe("consentRecordFrom", () => {
  const now = new Date("2026-11-29T12:00:00.000Z")
  const valid = {
    consent_id: "7f1c2a9e-4b1d-4c8e-9a3f-2d6b8e0c1a55",
    version: 2,
    preferences: true,
    analytics: false,
    marketing: false,
    decided_at: "2026-11-29T11:59:58.000Z",
  }

  it("keeps exactly what the visitor chose, nothing more", () => {
    expect(consentRecordFrom({ ...valid, ip: "1.2.3.4", email: "x@y.cz" }, now)).toEqual({
      consent_id: valid.consent_id,
      version: 2,
      preferences: true,
      analytics: false,
      marketing: false,
      decided_at: new Date(valid.decided_at),
    })
  })

  it("refuses a missing or odd identifier and non-boolean categories", () => {
    expect(consentRecordFrom({ ...valid, consent_id: "" }, now)).toBeNull()
    expect(consentRecordFrom({ ...valid, consent_id: "<script>" }, now)).toBeNull()
    expect(consentRecordFrom({ ...valid, analytics: "yes" }, now)).toBeNull()
    expect(consentRecordFrom({ ...valid, version: 0 }, now)).toBeNull()
  })

  it("uses the server clock when the browser's time is missing or implausible", () => {
    expect(consentRecordFrom({ ...valid, decided_at: undefined }, now)?.decided_at).toEqual(now)
    expect(consentRecordFrom({ ...valid, decided_at: "2030-01-01T00:00:00Z" }, now)?.decided_at).toEqual(now)
    expect(consentRecordFrom({ ...valid, decided_at: "nonsense" }, now)?.decided_at).toEqual(now)
  })
})
