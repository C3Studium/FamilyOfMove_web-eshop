"use client"

/*
 * Stav kroužkové části účtu (prototyp `useAccountArea`): načtená data +
 * všechno, co rodič udělal (omluvy, náhrady, platby, žádosti pojišťovnám,
 * přidané děti, souhlasy…), a odvozené seznamy.
 *
 * UKÁZKA: změny drží localStorage (`fom-acc-st:<režim>`). Každá akce je jedna
 * funkce — až bude API klubu, nahradí se voláním API.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  bookMakeup,
  createChild,
  excuse,
  joinEvent,
  leaveEvent,
  unbookMakeup,
  uploadInsuranceForm,
  requestInsurance,
  setActivityNotifications,
  setChildConsents,
  unexcuse,
  updateChild,
  type ActResult,
} from "@lib/data/activities"

import { sessionsBetween } from "./lib"
import type { AccountDataSet, Charge, Consents, InsuranceRequest, Kid } from "./types"

export type Notifications = { remind: boolean; sms: boolean; pay: boolean; camps: boolean; news: boolean }

type Changes = {
  excused: string[]
  booked: Record<string, string>
  credits: Record<string, number>
  paid: Record<string, string>
  requests: (Omit<InsuranceRequest, "date"> & { date: string })[]
  done: string[]
  joined: string[]
  kids: (Omit<Kid, "born"> & { born: string })[]
  consents: Record<string, Partial<Consents>>
  notif: Notifications
}

const fresh = (): Changes => ({
  excused: [],
  booked: {},
  credits: { ema: 1, tobias: 0 },
  paid: {},
  requests: [],
  done: [],
  joined: [],
  kids: [],
  consents: {},
  notif: { remind: true, sms: false, pay: true, camps: true, news: false },
})

/** Skutečný účet: stav ze serveru, akce volají backend a pak `refresh` (znovu načte data účtu). */
export type Remote = {
  excused: string[]
  notif: Notifications
  credits: Record<string, number>
  booked: Record<string, string>
  joined: string[]
  refresh: () => void
  toast: (kicker: string, text: string) => void
}

/** Soubor z prohlížeče → `{name, type, data}` (base64) pro nahrání na server. */
export const fileToUpload = (file: File) =>
  new Promise<{ name: string; type: string; data: string }>((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve({ name: file.name, type: file.type || "application/octet-stream", data: String(fr.result) })
    fr.onerror = () => reject(fr.error)
    fr.readAsDataURL(file)
  })

/** Datum jako YYYY-MM-DD v místním čase (ne přes UTC — půlnoc by ujela o den). */
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`

export function useArea(data: AccountDataSet, storageKey: string, remote?: Remote) {
  const [c, setC] = useState<Changes>(() =>
    remote ? { ...fresh(), credits: remote.credits, booked: remote.booked, joined: remote.joined, excused: remote.excused, notif: remote.notif } : fresh()
  )
  const [hydrated, setH] = useState(false)
  const cRef = useRef(c)
  cRef.current = c

  // Skutečný účet: po každém načtení ze serveru převzít omluvy a upozornění.
  const rExcused = remote?.excused
  const rNotif = remote?.notif
  const rCredits = remote?.credits
  const rBooked = remote?.booked
  const rJoined = remote?.joined
  useEffect(() => {
    if (rExcused && rNotif) setC((p) => ({ ...p, excused: rExcused, notif: rNotif, credits: rCredits ?? {}, booked: rBooked ?? {}, joined: rJoined ?? [] }))
  }, [rExcused, rNotif, rCredits, rBooked, rJoined])

  useEffect(() => {
    if (remote) {
      setH(true)
      return
    }
    try {
      const v = JSON.parse(localStorage.getItem(storageKey) || "null")
      if (v) setC({ ...fresh(), ...v })
    } catch {
      /* poškozený záznam = čistý stav */
    }
    setH(true)
  }, [storageKey])

  useEffect(() => {
    if (!hydrated || remote) return
    try {
      localStorage.setItem(storageKey, JSON.stringify(c))
    } catch {
      /* plné úložiště — změny platí do obnovení stránky */
    }
  }, [c, hydrated, storageKey, remote])

  const patch = useCallback((f: (p: Changes) => Partial<Changes>) => setC((p) => ({ ...p, ...f(p) })), [])
  const today = data.today

  const kids = useMemo<Kid[]>(
    () => [
      ...data.kids.map((k) => ({ ...k, consents: { ...k.consents, ...(c.consents[k.id] ?? {}) } })),
      ...c.kids.map((k) => ({ ...k, born: new Date(k.born), consents: { ...k.consents, ...(c.consents[k.id] ?? {}) } })),
    ],
    [data.kids, c.kids, c.consents]
  )
  const kid = useCallback((id: string | null | undefined) => kids.find((k) => k.id === id), [kids])
  const insurer = useCallback((code: string) => data.insurers.find((i) => i.code === code) ?? data.insurers[0], [data.insurers])

  const charges = useMemo<Charge[]>(
    () => data.charges.map((x) => (c.paid[x.no] && !x.paid ? { ...x, paid: new Date(c.paid[x.no]), method: "kartou" } : x)),
    [data.charges, c.paid]
  )
  const open = useMemo(() => charges.filter((x) => !x.paid).sort((a, b) => +(a.due ?? 0) - +(b.due ?? 0)), [charges])
  const paid = useMemo(() => charges.filter((x) => x.paid).sort((a, b) => +(b.paid ?? 0) - +(a.paid ?? 0)), [charges])
  const isLate = useCallback((x: Charge) => !x.paid && !!x.due && x.due < today, [today])
  /** „Zaplaceno do": datum dítěte, posunuté zaplaceným předpisem s `extends`. */
  const paidTill = useCallback(
    (k: Kid) => {
      if (!k.paidTill) return undefined
      const e = charges.find((x) => x.kid === k.id && x.paid && x.extends)
      return e?.extends ?? k.paidTill
    },
    [charges]
  )

  const requests = useMemo<InsuranceRequest[]>(
    () => [...c.requests.map((r) => ({ ...r, date: new Date(r.date) })), ...data.requests],
    [c.requests, data.requests]
  )
  /** Letošní žádost dítěte (pojišťovna přispívá jednou za kalendářní rok). */
  const requestThisYear = useCallback(
    (id: string) => requests.find((r) => r.kid === id && r.date.getFullYear() === today.getFullYear()),
    [requests, today]
  )
  const claimable = useMemo(() => kids.filter((k) => k.insurer && !requestThisYear(k.id)), [kids, requestThisYear])

  const sessions = useCallback(
    (from: Date, to: Date) => sessionsBetween(from, to, data, kids, c.excused, c.booked, c.joined),
    [data, kids, c.excused, c.booked, c.joined]
  )

  const remoteActions = useMemo(() => {
    if (!remote) return null
    const done = <T,>(r: ActResult<T>, ok?: string) => {
      if (!r.ok) {
        remote.toast("Nepovedlo se", r.error)
        return false
      }
      if (ok) remote.toast("Uloženo", ok)
      remote.refresh()
      return true
    }
    const soon = () => remote.toast("Připravujeme", "Tohle zatím jde jen domluvou s trenérem.")
    return {
      toggleExcuse: async (id: string, kidId: string) => {
        const date = id.slice(kidId.length + 1)
        const on = cRef.current.excused.includes(id)
        patch((p) => ({ excused: on ? p.excused.filter((x) => x !== id) : [...p.excused, id] }))
        const r = on ? await unexcuse(kidId, date) : await excuse(kidId, date)
        if (r.ok) patch(() => ({ excused: r.data.excused }))
        else {
          patch((p) => ({ excused: on ? [...p.excused, id] : p.excused.filter((x) => x !== id) }))
          remote.toast("Nepovedlo se", r.error)
        }
      },
      book: async (m: string, k: string) => {
        const r = await bookMakeup(m, k)
        if (r.ok) patch(() => ({ credits: r.data.credits, booked: r.data.booked }))
        done(r)
      },
      unbook: async (m: string) => {
        const k = cRef.current.booked[m]
        if (!k) return
        const r = await unbookMakeup(m, k)
        if (r.ok) patch(() => ({ credits: r.data.credits, booked: r.data.booked }))
        done(r)
      },
      /** Zaplacení zapisuje backend (brána / převod) — tady jen znovu načíst. */
      pay: (_no: string) => remote.refresh(),
      /** S `file` = formulář pojišťovny k potvrzení (nahraje se), jinak potvrzení od spolku hned. */
      addRequest: async (r: InsuranceRequest, file?: File | null) => {
        if (file) {
          done(await uploadInsuranceForm({ child_id: r.kid, insurer: r.insurer, charges: [r.charge] }, await fileToUpload(file)))
          return
        }
        done(await requestInsurance({ child_id: r.kid, insurer: r.insurer, charges: [r.charge], mode: "pdf" }))
      },
      markDone: (_id: string) => soon(),
      /** Akce z účtu: `ev:<akce>:<dítě>`. */
      toggleJoin: async (id: string) => {
        const [, ev, kid] = id.split(":")
        if (!ev || !kid) return soon()
        const on = cRef.current.joined.includes(id)
        patch((p) => ({ joined: on ? p.joined.filter((x) => x !== id) : [...p.joined, id] }))
        const r = on ? await leaveEvent(ev, kid) : await joinEvent(ev, kid)
        if (r.ok) patch(() => ({ joined: r.data.joined }))
        else patch((p) => ({ joined: on ? [...p.joined, id] : p.joined.filter((x) => x !== id) }))
        done(r)
      },
      addKid: async (k: Kid) => {
        done(
          await createChild({
            first: k.first, last: k.last, born: ymd(k.born), insurer: k.insurer, health: k.health ?? "",
            contacts: k.contacts, consents: k.consents,
          })
        )
      },
      updateKid: async (id: string, d: Partial<Kid>) => {
        done(
          await updateChild(id, {
            first: d.first, last: d.last, born: d.born ? ymd(d.born) : undefined, insurer: d.insurer, health: d.health,
            contacts: d.contacts, consents: d.consents,
          }),
          "Údaje dítěte jsou uložené."
        )
      },
      setConsent: async (id: string, key: keyof Consents, v: boolean) => {
        patch((p) => ({ consents: { ...p.consents, [id]: { ...(p.consents[id] ?? {}), [key]: v } } }))
        done(await setChildConsents(id, { [key]: v }))
      },
      setNotif: async (key: keyof Notifications, v: boolean) => {
        patch((p) => ({ notif: { ...p.notif, [key]: v } }))
        const r = await setActivityNotifications({ [key]: v })
        if (!r.ok) remote.toast("Nepovedlo se", r.error)
      },
      reset: () => remote.refresh(),
    }
  }, [remote, patch])

  const actions = useMemo(
    () => ({
      /** Omluvit / vrátit omluvu; omluva připíše jednu náhradu. */
      toggleExcuse: (id: string, kidId: string) =>
        patch((p) => {
          const on = p.excused.includes(id)
          return {
            excused: on ? p.excused.filter((x) => x !== id) : [...p.excused, id],
            credits: { ...p.credits, [kidId]: Math.max(0, (p.credits[kidId] ?? 0) + (on ? -1 : 1)) },
          }
        }),
      book: (makeupId: string, kidId: string) =>
        patch((p) =>
          p.credits[kidId] ? { booked: { ...p.booked, [makeupId]: kidId }, credits: { ...p.credits, [kidId]: p.credits[kidId] - 1 } } : {}
        ),
      unbook: (makeupId: string) =>
        patch((p) => {
          const k = p.booked[makeupId]
          const b = { ...p.booked }
          delete b[makeupId]
          return { booked: b, credits: { ...p.credits, [k]: (p.credits[k] ?? 0) + 1 } }
        }),
      pay: (no: string) => patch((p) => ({ paid: { ...p.paid, [no]: today.toISOString() } })),
      addRequest: (r: InsuranceRequest, _file?: File | null) => patch((p) => ({ requests: [{ ...r, date: r.date.toISOString() }, ...p.requests] })),
      markDone: (id: string) => patch((p) => ({ done: [...p.done, id] })),
      toggleJoin: (id: string) => patch((p) => ({ joined: p.joined.includes(id) ? p.joined.filter((x) => x !== id) : [...p.joined, id] })),
      addKid: (k: Kid) => patch((p) => ({ kids: [...p.kids, { ...k, born: k.born.toISOString() }] })),
      /** V ukázce jdou upravit jen děti přidané v tomhle prohlížeči. */
      updateKid: (id: string, d: Partial<Kid>) =>
        patch((p) => ({
          kids: p.kids.map((k) => (k.id === id ? { ...k, ...d, born: (d.born ?? new Date(k.born)).toISOString() } : k)),
        })),
      setConsent: (id: string, key: keyof Consents, v: boolean) =>
        patch((p) => ({ consents: { ...p.consents, [id]: { ...(p.consents[id] ?? {}), [key]: v } } })),
      setNotif: (key: keyof Notifications, v: boolean) => patch((p) => ({ notif: { ...p.notif, [key]: v } })),
      reset: () => setC(fresh()),
    }),
    [patch, today]
  )

  return {
    data, today, hydrated, kids, kid, insurer, charges, open, paid, isLate, paidTill, requests, requestThisYear, claimable, sessions,
    excused: c.excused, booked: c.booked, credits: c.credits, done: c.done, joined: c.joined, notif: c.notif,
    isOwnKid: (id: string) => (remote ? true : c.kids.some((k) => k.id === id)),
    remote: !!remote,
    ...(remoteActions ?? actions),
  }
}

export type AccountArea = ReturnType<typeof useArea>
