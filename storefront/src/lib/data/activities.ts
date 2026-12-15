"use server"

/*
 * Aktivity spolku (kroužky, tábory) — volání backendu `/store/activities/*` (Rust).
 * Veřejné (nabídka, pojišťovny, zkušební hodina, poptávka) jen s publishable key,
 * ostatní za přihlášeného rodiče (JWT z cookie). Chyby se vrací jako `{ok:false, error}`
 * s českou větou z backendu — stránka ji rovnou ukáže.
 */
import { sdk } from "@lib/config"

import { getAuthHeaders } from "./cookies"

export type ActResult<T> = { ok: true; data: T } | { ok: false; error: string; status?: number }

const call = async <T,>(path: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET", body?: unknown, auth = true): Promise<ActResult<T>> => {
  try {
    const data = await sdk.client.fetch<T>(`/store/activities${path}`, {
      method,
      headers: auth ? { ...(await getAuthHeaders()) } : {},
      body: body as Record<string, unknown> | undefined,
      cache: "no-store",
    })
    return { ok: true, data }
  } catch (e) {
    const err = e as { message?: string; status?: number }
    return { ok: false, error: err?.message || "Nepovedlo se spojit se serverem. Zkuste to prosím znovu.", status: err?.status }
  }
}

/* ── typy odpovědí (data jako řetězce YYYY-MM-DD) ─────────────────────── */

export type ApiKid = {
  id: string; first: string; last: string; born: string; color: string; textColor: string; group: string; level?: string | null
  coach?: string | null; coachTel?: string | null; place?: string | null; slots: { d: number; from: string; to: string }[]; since?: string | null
  insurer: string; insuredNo?: string | null; paidTill?: string | null; plan?: string | null; health?: string | null
  contacts: { name: string; rel: string; tel: string }[]; consents: { photo: boolean; alone: boolean; share: boolean }
  attendance?: (1 | 0 | "o")[]; wantedGroup?: string | null
  registrations?: { id: string; no: string; kind: "club" | "camp"; state: string; group_id?: string | null; camp_id?: string | null }[]
}
export type ApiCharge = {
  no: string; kid: string | null; title: string; sub: string; amount: number; due?: string | null; paid?: string | null; method?: string | null
  insurable?: boolean; extends?: string | null; vs?: string; state?: string; spd?: string | null; doc?: string | null
}
export type ApiAccount = {
  dataset: {
    today: string; household?: string
    kids: ApiKid[]
    insurers: { code: string; short: string; name: string; amount: number; how: string; ownForm?: boolean }[]
    charges: ApiCharge[]
    requests: { no: string; kid: string; insurer: string; charge: string; status: "wait" | "done" | "rejected"; date: string; text: string; doc?: string | null }[]
    registrations: {
      id: string; no: string; from: string; to?: string; title: string; place: string; time?: string | null; kid: string
      status: [string, "" | "w" | "n"]; note: string; camp: boolean; past: boolean; docs: { id: string; title: string }[]; charges: string[]
      event?: boolean; open?: boolean; photos?: string | null; missingDocs?: { key: string; title: string; note?: string | null }[]
    }[]
    daysOff: { from: string; to: string; label: string }[]
    makeups: { id: string; date: string; from: string; to: string; title: string; place: string; forKids: string[]; free: number }[]
    bank: { account: string; bankName: string; holder: string; iban?: string }
    club: { name: string; ico: string; city: string; signer: string }
  }
  state: {
    excused: string[]
    notif: { remind: boolean; sms: boolean; pay: boolean; camps: boolean; news: boolean }
    credits: Record<string, number>
    booked: Record<string, string>
    joined: string[]
  }
}

/* ── veřejné ──────────────────────────────────────────────────────────── */

export async function getActivitiesOffer() {
  return call<Record<string, unknown>>("/offer", "GET", undefined, false)
}
export async function getActivityOffer(id: string) {
  return call<Record<string, unknown>>(`/offer/${encodeURIComponent(id)}`, "GET", undefined, false)
}
export async function getTrialSlots(groupId: string) {
  return call<{ items: { id: string; date: string; from: string; to: string; place: string; group: string; free: number | null }[] }>(
    `/trials/slots?group_id=${encodeURIComponent(groupId)}`, "GET", undefined, false
  )
}
export async function bookTrial(input: {
  group_id: string; session_id?: string; date?: string; parent: { name: string; email: string; phone: string }; child: { name: string; born?: string }; note?: string; website?: string
}) {
  return call<{ trial: { id: string; date: string; from: string; to: string; place: string; group: string } | null }>("/trials", "POST", input, false)
}
export async function sendInquiry(input: {
  kind?: "workshop" | "camp" | "club" | "other"; name: string; email: string; phone?: string; organization?: string; wish_date?: string; people?: number; place?: string; message?: string; website?: string
  /** Vyplněná přihláška bez účtu (kroužek / tábor) — backend z ní udělá PDF pro rodiče. */
  application?: Record<string, unknown>
}) {
  return call<{ inquiry: { id: string; no: string } | null }>("/inquiries", "POST", input, false)
}

/* ── rodič ────────────────────────────────────────────────────────────── */

export async function getActivitiesAccount() {
  return call<ApiAccount>("/account")
}

type KidInput = {
  first?: string; last?: string; born?: string; insurer?: string; health?: string
  contacts?: { name: string; rel: string; tel: string }[]; consents?: Partial<{ photo: boolean; alone: boolean; share: boolean }>
}
export async function createChild(input: KidInput) {
  return call<{ kid: ApiKid }>("/children", "POST", input)
}
export async function updateChild(id: string, input: KidInput) {
  return call<{ kid: ApiKid }>(`/children/${encodeURIComponent(id)}`, "PATCH", input)
}
export async function setChildConsents(id: string, consents: Partial<{ photo: boolean; alone: boolean; share: boolean }>) {
  return call<{ kid: ApiKid }>(`/children/${encodeURIComponent(id)}/consents`, "PUT", consents)
}
export async function deleteChild(id: string) {
  return call<{ id: string }>(`/children/${encodeURIComponent(id)}`, "DELETE")
}

export async function register(input: Record<string, unknown>) {
  return call<{ registration: { id: string; no: string; kind: string; state: string; waitlist_pos: number | null }; charges: ApiCharge[]; documents: { id: string; title: string }[] }>(
    "/registrations", "POST", input
  )
}
export async function cancelRegistration(id: string, reason: string) {
  return call<{ registration: { id: string; state: string } }>(`/registrations/${encodeURIComponent(id)}/cancel`, "POST", { reason })
}

export async function excuse(childId: string, date: string) {
  return call<{ excused: string[] }>("/excuses", "POST", { child_id: childId, date })
}
export async function unexcuse(childId: string, date: string) {
  return call<{ excused: string[] }>(`/excuses/${encodeURIComponent(childId)}/${encodeURIComponent(date)}`, "DELETE")
}

export async function startPayment(charges: string[], method: "card" | "wallet") {
  return call<{ payment_id: string; redirect_url: string }>("/payments", "POST", { charges, method, country_code: "cz" })
}
export async function getPayment(id: string) {
  return call<{ id: string; state: "created" | "pending" | "paid" | "cancelled" | "failed"; charges: string[]; amount: number }>(`/payments/${encodeURIComponent(id)}`)
}

export async function getDocument(id: string) {
  return call<{ url: string; filename: string }>(`/documents/${encodeURIComponent(id)}`)
}

export async function requestInsurance(input: { child_id: string; insurer: string; charges: string[]; mode: "pdf" | "form" }) {
  return call<{ request: { no: string; status: string; doc: string | null }; doc: { id: string } | null }>("/insurance-requests", "POST", input)
}

export async function setActivityNotifications(n: Partial<{ remind: boolean; sms: boolean; pay: boolean; camps: boolean; news: boolean }>) {
  return call<{ notif: Record<string, boolean> }>("/notifications", "PUT", n)
}

/* ── náhrady, akce, soubory ───────────────────────────────────────────── */

type MakeupState = { credits: Record<string, number>; booked: Record<string, string> }
export async function bookMakeup(sessionId: string, childId: string) {
  return call<MakeupState>("/makeups", "POST", { session_id: sessionId, child_id: childId })
}
export async function unbookMakeup(sessionId: string, childId: string) {
  return call<MakeupState>(`/makeups/${encodeURIComponent(sessionId)}/${encodeURIComponent(childId)}`, "DELETE")
}
export async function joinEvent(eventId: string, childId: string) {
  return call<{ joined: string[] }>(`/events/${encodeURIComponent(eventId)}/join`, "POST", { child_id: childId })
}
export async function leaveEvent(eventId: string, childId: string) {
  return call<{ joined: string[] }>(`/events/${encodeURIComponent(eventId)}/join/${encodeURIComponent(childId)}`, "DELETE")
}

type UploadFile = { name: string; type: string; data: string }
export async function uploadCampDoc(registrationId: string, docKey: string, file: UploadFile) {
  return call<{ doc: { id: string; title: string } }>("/uploads", "POST", { kind: "camp_doc", registration_id: registrationId, doc_key: docKey, file })
}
export async function uploadInsuranceForm(input: { child_id: string; insurer: string; charges: string[] }, file: UploadFile) {
  return call<{ request: { no: string; status: string }; doc: { id: string } }>("/uploads", "POST", { kind: "insurance_form", ...input, file })
}

type Link = { url: string; filename: string }
export async function getStatement(year: number) {
  return call<Link>(`/statements/${year}`)
}
export async function getAccountExport() {
  return call<Link>("/export")
}
export async function getCalendar(id: string) {
  return call<Link>(`/calendar/${encodeURIComponent(id)}`)
}
export async function getEmployerInvoice(chargeNo: string) {
  return call<Link>(`/charges/${encodeURIComponent(chargeNo)}/invoice`)
}
export async function getCampInfo(registrationId: string) {
  return call<Link>(`/registrations/${encodeURIComponent(registrationId)}/info`)
}
export async function emailInsuranceConfirmation(no: string) {
  return call<{ sent: boolean }>(`/insurance-requests/${encodeURIComponent(no)}/email`, "POST", {})
}
