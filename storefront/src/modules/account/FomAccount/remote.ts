/*
 * Skutečný účet: odpověď `GET /store/activities/account` → `AccountDataSet` (data jako `Date`).
 * Tvar odpovídá ukázce (`demoData.ts`), takže stránky účtu se nemění.
 */
import type { ApiAccount } from "@lib/data/activities"

import type { AccountDataSet } from "./types"

const d = (v?: string | null): Date | undefined => (v ? new Date(`${v.slice(0, 10)}T00:00:00`) : undefined)

export function toDataSet(api: ApiAccount): AccountDataSet {
  const x = api.dataset
  return {
    today: d(x.today) ?? new Date(),
    household: x.household,
    kids: x.kids.map((k) => ({
      ...k,
      born: d(k.born) ?? new Date(),
      level: k.level ?? undefined,
      coach: k.coach ?? undefined,
      coachTel: k.coachTel ?? undefined,
      place: k.place ?? undefined,
      since: k.since ?? undefined,
      insurer: k.insurer ?? "",
      insuredNo: k.insuredNo ?? undefined,
      paidTill: d(k.paidTill),
      plan: k.plan ?? undefined,
      health: k.health ?? undefined,
      wantedGroup: k.wantedGroup ?? undefined,
      contacts: k.contacts ?? [],
    })),
    insurers: x.insurers,
    charges: x.charges.map((c) => ({
      ...c,
      due: d(c.due),
      paid: d(c.paid),
      method: c.method ? ({ card: "kartou", wallet: "Apple / Google Pay", transfer: "převodem", cash: "hotově" } as Record<string, string>)[c.method] ?? c.method : undefined,
      extends: d(c.extends),
    })),
    requests: x.requests.map((r) => ({ ...r, date: d(r.date) ?? new Date() })),
    registrations: x.registrations.map((r) => ({ ...r, no: r.no ?? undefined, from: d(r.from) ?? new Date(), to: d(r.to), time: r.time ?? undefined })),
    daysOff: x.daysOff.map((o) => ({ from: d(o.from) ?? new Date(), to: d(o.to) ?? new Date(), label: o.label })),
    makeups: x.makeups.map((m) => ({ ...m, date: d(m.date) ?? new Date() })),
    bank: x.bank,
    club: x.club,
  }
}
