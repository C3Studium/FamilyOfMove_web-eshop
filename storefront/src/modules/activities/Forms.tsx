"use client"

/*
 * Formuláře aktivit na webu (backend `/store/activities/*`):
 *  - SignupForm — přihláška na kroužek / tábor (přihlášený rodič; dítě z účtu nebo nové),
 *  - TrialForm — první trénink zdarma (bez účtu),
 *  - InquiryForm — poptávka workshopu / akce (bez účtu).
 * Vzhled z kitu účtu (Field, FieldGrid, ui.*), texty česky, chyby z backendu rovnou česky.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react"

import {
  bookTrial,
  createChild,
  getTrialSlots,
  register,
  sendInquiry,
  type ApiKid,
} from "@lib/data/activities"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useForm, mailOk } from "@modules/account/FomAccount/useForm"
import { Arrow, Field, FieldGrid, cx, ui } from "@modules/account/FomAccount/ui"

import s from "./forms.module.scss"
import DateField, { bornView, todayIso } from "@modules/account/FomAccount/DateField"

const fmtKc = (n?: number | null) => (n == null ? "—" : `${n.toLocaleString("cs-CZ")} Kč`)
const DAY = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"]
const dcs = (iso?: string | null) => (iso ? new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString("cs-CZ", { day: "numeric", month: "numeric", year: "numeric" }) : "")

type Insurer = { code: string; short: string; name: string }
type Slot = { id: string; day: number; from: string; to: string; free: number | null }
export type GroupOffer = {
  id: string; name: string; club: string; age?: string; place: string; venue?: string; coach?: string | null
  slots: Slot[]; prices: Record<string, { term: number | null; year: number | null }>
  periods?: { key: "h1" | "h2" | "year"; label: string; from: string; to: string }[]; terms_version?: string | null; waitlist?: boolean
}
export type CampOffer = {
  id: string; name: string; kind: string; from: string; to: string; place: string; address?: string; age?: string; state: string
  price_amount: number; member_price?: number | null; deposit?: number | null; daily_time?: string | null; free: number
  includes?: string; required_docs?: { key: string; title: string; note?: string }[]; cancellation_tiers?: { days_before: number; fee_percent: number }[]
  tshirt_sizes?: string[]; terms_version?: string | null; info_sections?: { title: string; text: string }[]
}

function Check({ checked, onChange, children, invalid }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; invalid?: boolean }) {
  return (
    <label className={cx(ui.chk, invalid && ui.chkErr)} data-invalid={invalid || undefined}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <i />
      <span>{children}</span>
    </label>
  )
}

function Done({ kicker, title, children }: { kicker: string; title: string; children: ReactNode }) {
  // Po odeslání ukázat potvrzení (formulář byl dlouhý, stránka zůstala dole).
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "smooth" })
  }, [])
  return (
    <div className={s.done} role="status">
      <p className={s.kicker}>{kicker}</p>
      <h2>{title}</h2>
      {children}
    </div>
  )
}

/* ── přihláška ────────────────────────────────────────────────────────── */

type ChildFields = { child: string; first: string; last: string; born: string; insurer: string }

export function SignupForm({
  kind,
  group,
  camp,
  kids,
  parent,
  insurers,
  termsHref,
}: {
  kind: "club" | "camp"
  group?: GroupOffer
  camp?: CampOffer
  kids: ApiKid[] | null
  parent: { name: string; email: string; phone: string }
  insurers: Insurer[]
  termsHref: string
}) {
  const f = useForm({
    child: kids?.[0]?.id ?? "new", first: "", last: "", born: "", insurer: "",
    plan: "term", period: (group?.periods?.find((p) => p.key !== "year")?.key ?? "h1") as string,
    photo: true as boolean, alone: false as boolean, share: true as boolean, terms: false as boolean, health_processing: false as boolean, note: "",
    address: "", swimmer: "", tshirt: "", phone: parent.phone, parent2: "", parent2phone: "",
    contact: "", contactRel: "", contactTel: "", pickupAlone: false as boolean, pickupPersons: "",
    allergies: "", medication: "", restrictions: "", diet: "", healthNote: "", insured: "",
  })
  const [slots, setSlots] = useState<string[]>(() => (group?.slots ?? []).map((x) => x.id))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const [done, setDone] = useState<null | { no: string; state: string; charges: { no: string; title: string; amount: number; due?: string | null; vs?: string }[] }>(null)

  if (!kids)
    return (
      <div className={s.box}>
        <p className={s.kicker}>Přihláška</p>
        <h2>Nejdřív se přihlas do účtu</h2>
        <p className={s.p}>Přihlášku podává rodič ze svého účtu — děti, platby a doklady pak najdeš na jednom místě. Účet založíš za minutu.</p>
        <LocalizedClientLink href="/account" className={cx(ui.cta, ui.ctaK)}>
          Přihlásit / založit účet
          <Arrow />
        </LocalizedClientLink>
      </div>
    )

  const kid = kids.find((k) => k.id === f.v.child)
  const nSlots = Math.max(1, slots.length)
  const price = group ? group.prices[String(Math.min(Math.max(nSlots, 1), 3))]?.[f.v.plan as "term" | "year"] ?? null : camp?.price_amount ?? null
  const periodOptions = (group?.periods ?? []).filter((p) => (f.v.plan === "year" ? p.key === "year" : p.key !== "year"))

  const submit = async () => {
    setErr("")
    const newKid = f.v.child === "new"
    const rules: Partial<Record<string, boolean>> = {
      first: newKid && !f.v.first.trim(),
      last: newKid && !f.v.last.trim(),
      born: newKid && !f.v.born,
      insurer: newKid && !f.v.insurer,
      terms: !f.v.terms,
    }
    if (kind === "club") rules.slots = slots.length === 0
    if (kind === "camp") {
      Object.assign(rules, { swimmer: !f.v.swimmer, tshirt: !f.v.tshirt.trim(), phone: f.v.phone.trim().length < 9, health_processing: !f.v.health_processing })
    }
    if (!f.check(rules as never)) return
    setBusy(true)
    try {
      let childId = f.v.child
      let insurer = kid?.insurer ?? f.v.insurer
      if (newKid) {
        const c = await createChild({ first: f.v.first.trim(), last: f.v.last.trim(), born: f.v.born, insurer: f.v.insurer, consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share } })
        if (!c.ok) return setErr(c.error)
        childId = c.data.kid.id
        insurer = f.v.insurer
      }
      const ch = newKid ? { first: f.v.first, last: f.v.last, born: f.v.born } : { first: kid?.first ?? "", last: kid?.last ?? "", born: kid?.born ?? "" }
      const body =
        kind === "club"
          ? {
              kind, child_id: childId, group_id: group?.id, slot_ids: slots, plan: f.v.plan, period: f.v.plan === "year" ? "year" : f.v.period,
              note: f.v.note, terms_version: group?.terms_version ?? null, consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share },
            }
          : {
              kind, child_id: childId, camp_id: camp?.id, terms_version: camp?.terms_version ?? null, insured_no: f.v.insured || undefined,
              consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share },
              application: {
                child: { ...ch, address: f.v.address, insurer, swimmer: f.v.swimmer, tshirt: f.v.tshirt },
                parents: [
                  { name: parent.name, phone: f.v.phone, email: parent.email },
                  ...(f.v.parent2.trim() ? [{ name: f.v.parent2, phone: f.v.parent2phone, email: null }] : []),
                ],
                contacts: f.v.contact.trim() ? [{ name: f.v.contact, rel: f.v.contactRel, tel: f.v.contactTel }] : [],
                pickup: { alone: f.v.pickupAlone, persons: f.v.pickupPersons.trim() ? f.v.pickupPersons.split(",").map((x) => ({ name: x.trim(), rel: "" })) : [] },
                health: { allergies: f.v.allergies, medication: f.v.medication, restrictions: f.v.restrictions, diet: f.v.diet, note: f.v.healthNote },
                consents: { terms: f.v.terms, health_processing: f.v.health_processing, photo: f.v.photo, share: f.v.share },
                note: f.v.note,
              },
            }
      const r = await register(body)
      if (!r.ok) return setErr(r.error)
      setDone({ no: r.data.registration.no, state: r.data.registration.state, charges: r.data.charges })
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    const msg: Record<string, string> = {
      submitted: "Přihlášku máme. Do pár dní ji potvrdíme a pošleme platební údaje e-mailem.",
      confirmed: "Přihláška je potvrzená. Platbu najdeš v účtu v Platbách — kartou, QR kódem nebo převodem.",
      waitlist: "Kapacita je teď plná, jsi mezi náhradníky. Jakmile se uvolní místo, ozveme se.",
      prereg: "Předregistrace je uložená. Zatím nic neplať — až otevřeme platby, pošleme zálohu.",
    }
    return (
      <Done kicker={`Přihláška ${done.no}`} title="Hotovo, díky!">
        <p className={s.p}>{msg[done.state] ?? "Přihláška je uložená."}</p>
        {done.charges.length > 0 && (
          <ul className={s.charges}>
            {done.charges.map((c) => (
              <li key={c.no}>
                <span>{c.title}</span>
                <b>{fmtKc(c.amount)}</b>
                <small>VS {c.vs} · splatné {dcs(c.due)}</small>
              </li>
            ))}
          </ul>
        )}
        <LocalizedClientLink href={done.charges.length ? "/account/platby" : "/account"} className={cx(ui.cta, ui.ctaK)}>
          {done.charges.length ? "Zaplatit v účtu" : "Do účtu"}
          <Arrow />
        </LocalizedClientLink>
      </Done>
    )
  }

  const ins = insurers.map((i) => ({ value: i.code, label: `${i.code} · ${i.short}` }))
  return (
    <form
      className={s.form}
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <section className={s.sec}>
        <h3>Dítě</h3>
        <FieldGrid>
          <Field
            id="sChild"
            wide
            label="Koho přihlašuješ"
            value={f.v.child}
            onChange={f.set("child") as never}
            options={[...kids.map((k) => ({ value: k.id, label: `${k.first} ${k.last}` })), { value: "new", label: "+ Nové dítě" }]}
          />
          {f.v.child === "new" && (
            <>
              <Field id="sFirst" label="Jméno" value={f.v.first} onChange={f.set("first")} invalid={f.err.first} shake={f.shake} error="Doplň jméno." />
              <Field id="sLast" label="Příjmení" value={f.v.last} onChange={f.set("last")} invalid={f.err.last} shake={f.shake} error="Doplň příjmení." />
              <DateField id="sBorn" label="Datum narození" view={bornView()} max={todayIso()} value={f.v.born} onChange={f.set("born")} invalid={f.err.born} shake={f.shake} error="Vyplň datum narození." />
              <Field id="sIns" label="Zdravotní pojišťovna" value={f.v.insurer} onChange={f.set("insurer") as never} invalid={f.err.insurer} shake={f.shake} error="Vyber pojišťovnu." options={[{ value: "", label: "Vyber…" }, ...ins]} />
            </>
          )}
        </FieldGrid>
      </section>

      {kind === "club" && group && (
        <section className={s.sec}>
          <h3>Kdy</h3>
          {group.slots.map((sl) => (
            <Check key={sl.id} checked={slots.includes(sl.id)} onChange={(v) => setSlots((p) => (v ? [...p, sl.id] : p.filter((x) => x !== sl.id)))} invalid={(f.err as Record<string, boolean>).slots}>
              <b>{DAY[sl.day]}</b> {sl.from}–{sl.to}
              {sl.free === 0 ? " · plno (náhradník)" : sl.free != null ? ` · ${sl.free} volných míst` : ""}
            </Check>
          ))}
          <FieldGrid>
            <Field id="sPlan" label="Platím" value={f.v.plan} onChange={f.set("plan") as never} options={[{ value: "term", label: "Za pololetí" }, { value: "year", label: "Za celý rok" }]} />
            {f.v.plan === "term" && periodOptions.length > 0 && (
              <Field id="sPeriod" label="Od" value={f.v.period} onChange={f.set("period") as never} options={periodOptions.map((p) => ({ value: p.key, label: p.label }))} />
            )}
          </FieldGrid>
        </section>
      )}

      {kind === "camp" && camp && (
        <>
          <section className={s.sec}>
            <h3>Údaje na tábor</h3>
            <FieldGrid>
              <Field id="cAddr" wide label="Bydliště dítěte" value={f.v.address} onChange={f.set("address")} />
              <Field id="cSwim" label="Plave" value={f.v.swimmer} onChange={f.set("swimmer") as never} invalid={f.err.swimmer} shake={f.shake} error="Vyber." options={[{ value: "", label: "Vyber…" }, { value: "yes", label: "Ano" }, { value: "partly", label: "Částečně" }, { value: "no", label: "Ne" }]} />
              {camp.tshirt_sizes && camp.tshirt_sizes.length ? (
                <Field id="cTee" label="Velikost trička" value={f.v.tshirt} onChange={f.set("tshirt") as never} invalid={f.err.tshirt} shake={f.shake} error="Vyber velikost." options={[{ value: "", label: "Vyber…" }, ...camp.tshirt_sizes.map((x) => ({ value: x, label: x }))]} />
              ) : (
                <Field id="cTee" label="Velikost trička" hint="např. 134 nebo S" value={f.v.tshirt} onChange={f.set("tshirt")} invalid={f.err.tshirt} shake={f.shake} error="Doplň velikost." />
              )}
              <Field id="cIns" label="Číslo pojištěnce" hint="pro lékaře na táboře" inputMode="numeric" value={f.v.insured} onChange={f.set("insured")} />
            </FieldGrid>
          </section>
          <section className={s.sec}>
            <h3>Rodiče a kontakt v nouzi</h3>
            <FieldGrid>
              <Field id="cP1" label="Rodič" value={parent.name} disabled />
              <Field id="cP1t" label="Telefon" type="tel" value={f.v.phone} onChange={f.set("phone")} invalid={f.err.phone} shake={f.shake} error="Doplň telefon." />
              <Field id="cP2" label="Druhý rodič" hint="nepovinné" value={f.v.parent2} onChange={f.set("parent2")} />
              <Field id="cP2t" label="Jeho telefon" type="tel" value={f.v.parent2phone} onChange={f.set("parent2phone")} />
              <Field id="cC" label="Kontakt v nouzi" hint="babička, soused…" value={f.v.contact} onChange={f.set("contact")} />
              <Field id="cCt" label="Telefon" type="tel" value={f.v.contactTel} onChange={f.set("contactTel")} />
            </FieldGrid>
            {camp.kind === "příměstský" && (
              <>
                <Check checked={f.v.pickupAlone as boolean} onChange={(v) => f.setV((p) => ({ ...p, pickupAlone: v }))}>
                  Dítě může odcházet domů samo
                </Check>
                <FieldGrid>
                  <Field id="cPick" wide label="Kdo smí dítě vyzvedávat" hint="jména oddělená čárkou" value={f.v.pickupPersons} onChange={f.set("pickupPersons")} />
                </FieldGrid>
              </>
            )}
          </section>
          <section className={s.sec}>
            <h3>Zdraví</h3>
            <FieldGrid>
              <Field id="hA" label="Alergie" value={f.v.allergies} onChange={f.set("allergies")} />
              <Field id="hM" label="Léky" value={f.v.medication} onChange={f.set("medication")} />
              <Field id="hR" label="Omezení" value={f.v.restrictions} onChange={f.set("restrictions")} />
              <Field id="hD" label="Strava" value={f.v.diet} onChange={f.set("diet")} />
              <Field id="hN" wide multiline label="Co by měl vedoucí vědět" value={f.v.healthNote} onChange={f.set("healthNote") as never} />
            </FieldGrid>
            {camp.required_docs && camp.required_docs.length > 0 && (
              <p className={s.hint}>S sebou: {camp.required_docs.map((d) => d.title + (d.note ? ` (${d.note})` : "")).join(", ")}.</p>
            )}
          </section>
        </>
      )}

      <section className={s.sec}>
        <h3>Souhlasy</h3>
        <Check checked={f.v.photo as boolean} onChange={(v) => f.setV((p) => ({ ...p, photo: v }))}>Fotky z tréninků a akcí smíme zveřejnit</Check>
        {kind === "club" && <Check checked={f.v.alone as boolean} onChange={(v) => f.setV((p) => ({ ...p, alone: v }))}>Po tréninku může odejít samo</Check>}
        <Check checked={f.v.share as boolean} onChange={(v) => f.setV((p) => ({ ...p, share: v }))}>Kontakt smíme dát ostatním rodičům (spolujízdy)</Check>
        {kind === "camp" && (
          <Check checked={f.v.health_processing as boolean} onChange={(v) => f.setV((p) => ({ ...p, health_processing: v }))} invalid={f.err.health_processing}>
            Souhlasím se zpracováním údajů o zdraví dítěte pro účely tábora
          </Check>
        )}
        <Check checked={f.v.terms as boolean} onChange={(v) => f.setV((p) => ({ ...p, terms: v }))} invalid={f.err.terms}>
          Souhlasím s <LocalizedClientLink href={termsHref}>podmínkami</LocalizedClientLink>
          {kind === "camp" && camp?.cancellation_tiers?.length
            ? ` (storno: ${camp.cancellation_tiers.map((t) => `${t.days_before} dní předem ${t.fee_percent} %`).join(", ")})`
            : ""}
        </Check>
        <FieldGrid>
          <Field id="sNote" wide multiline label="Poznámka" hint="nepovinné" value={f.v.note} onChange={f.set("note") as never} />
        </FieldGrid>
      </section>

      <div className={s.foot}>
        <div>
          <small>{kind === "club" ? (f.v.plan === "year" ? "Celý rok" : "Pololetí") : camp?.state === "prereg" ? "Předregistrace — zatím neplatíš" : "Cena tábora"}</small>
          <b>{fmtKc(price)}</b>
          {kind === "camp" && camp?.member_price ? <small>pro členy kroužku {fmtKc(camp.member_price)}</small> : null}
        </div>
        <button type="submit" className={cx(ui.cta, ui.ctaK)} disabled={busy}>
          {busy ? "Odesílám…" : "Odeslat přihlášku"}
          <Arrow />
        </button>
      </div>
      {err && (
        <p className={ui.formErr} role="alert">
          {err}
        </p>
      )}
    </form>
  )
}

/* ── zkušební trénink ─────────────────────────────────────────────────── */

export function TrialForm({ groups, preselect }: { groups: { id: string; name: string; time: string; place: string }[]; preselect?: string }) {
  const f = useForm({ group: preselect ?? groups[0]?.id ?? "", session: "", parent: "", email: "", phone: "", child: "", born: "", note: "", website: "" })
  const [slots, setSlots] = useState<{ id: string; date: string; from: string; to: string; free: number | null }[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const [done, setDone] = useState<null | { date: string; from: string; to: string; place: string; group: string }>(null)

  useEffect(() => {
    if (!f.v.group) return
    let live = true
    void getTrialSlots(f.v.group).then((r) => {
      if (!live) return
      const items = r.ok ? r.data.items : []
      setSlots(items)
      f.setV((p) => ({ ...p, session: items[0]?.id ?? "" }))
    })
    return () => {
      live = false
    }
  }, [f.v.group]) // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async () => {
    setErr("")
    if (!f.check({ session: !f.v.session, parent: !f.v.parent.trim(), email: !mailOk(f.v.email), phone: f.v.phone.trim().length < 9, child: !f.v.child.trim() })) return
    setBusy(true)
    const r = await bookTrial({
      group_id: f.v.group, session_id: f.v.session, parent: { name: f.v.parent.trim(), email: f.v.email.trim(), phone: f.v.phone.trim() },
      child: { name: f.v.child.trim(), born: f.v.born || undefined }, note: f.v.note, website: f.v.website,
    })
    setBusy(false)
    if (!r.ok) return setErr(r.error)
    if (r.data.trial) setDone(r.data.trial)
  }

  if (done)
    return (
      <Done kicker="Zkušební trénink" title="Máme tě zapsaného!">
        <p className={s.p}>
          <b>
            {done.group} · {dcs(done.date)} · {done.from}–{done.to}
          </b>
          <br />
          {done.place}. Potvrzení jsme poslali e-mailem. Vezmi si sportovní oblečení, pevné boty a pití.
        </p>
      </Done>
    )

  return (
    <form className={s.form} noValidate onSubmit={(e) => { e.preventDefault(); void submit() }}>
      <section className={s.sec}>
        <h3>Kam a kdy</h3>
        <FieldGrid>
          <Field id="tGroup" label="Skupina" value={f.v.group} onChange={f.set("group") as never} options={groups.map((g) => ({ value: g.id, label: `${g.name} · ${g.time}` }))} />
          <Field
            id="tSes"
            label="Trénink"
            value={f.v.session}
            onChange={f.set("session") as never}
            invalid={f.err.session}
            shake={f.shake}
            error="Teď není volný termín — napiš nám."
            options={slots.length ? slots.map((x) => ({ value: x.id, label: `${dcs(x.date)} · ${x.from}–${x.to}` })) : [{ value: "", label: "Žádný volný termín" }]}
          />
        </FieldGrid>
      </section>
      <section className={s.sec}>
        <h3>Kdo přijde</h3>
        <FieldGrid>
          <Field id="tChild" label="Jméno dítěte" value={f.v.child} onChange={f.set("child")} invalid={f.err.child} shake={f.shake} error="Doplň jméno." />
          <DateField id="tBorn" label="Datum narození" hint="nepovinné" view={bornView()} max={todayIso()} value={f.v.born} onChange={f.set("born")} />
          <Field id="tParent" label="Rodič" value={f.v.parent} onChange={f.set("parent")} invalid={f.err.parent} shake={f.shake} error="Doplň jméno." />
          <Field id="tPhone" type="tel" label="Telefon" value={f.v.phone} onChange={f.set("phone")} invalid={f.err.phone} shake={f.shake} error="Doplň telefon." />
          <Field id="tMail" type="email" wide label="E-mail" value={f.v.email} onChange={f.set("email")} invalid={f.err.email} shake={f.shake} error="Zkontroluj e-mail." />
          <Field id="tNote" wide multiline label="Poznámka" hint="nepovinné" value={f.v.note} onChange={f.set("note") as never} />
        </FieldGrid>
        <input className={s.hp} tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.v.website} onChange={f.set("website")} name="website" />
      </section>
      <div className={s.foot}>
        <div>
          <small>První trénink</small>
          <b>zdarma</b>
        </div>
        <button type="submit" className={cx(ui.cta, ui.ctaK)} disabled={busy}>
          {busy ? "Odesílám…" : "Zapsat na trénink"}
          <Arrow />
        </button>
      </div>
      {err && <p className={ui.formErr} role="alert">{err}</p>}
    </form>
  )
}

/* ── poptávka ─────────────────────────────────────────────────────────── */

export function InquiryForm({ subject, kind = "workshop" }: { subject?: string; kind?: "workshop" | "camp" | "club" | "other" }) {
  const f = useForm({ kind, name: "", email: "", phone: "", organization: "", wish: "", people: "", place: "", message: subject ? `${subject}\n\n` : "", website: "" })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const [no, setNo] = useState<string | null>(null)
  const kinds = useMemo(
    () => [
      { value: "workshop", label: "Workshop (4 hodiny)" },
      { value: "camp", label: "Tábor" },
      { value: "club", label: "Kroužek" },
      { value: "other", label: "Něco jiného" },
    ],
    []
  )
  const submit = async () => {
    setErr("")
    if (!f.check({ name: !f.v.name.trim(), email: !mailOk(f.v.email) })) return
    setBusy(true)
    const r = await sendInquiry({
      kind: f.v.kind as "workshop", name: f.v.name.trim(), email: f.v.email.trim(), phone: f.v.phone.trim(), organization: f.v.organization.trim(),
      wish_date: f.v.wish.trim(), people: f.v.people ? Number(f.v.people) : undefined, place: f.v.place.trim(), message: f.v.message.trim(), website: f.v.website,
    })
    setBusy(false)
    if (!r.ok) return setErr(r.error)
    setNo(r.data.inquiry?.no ?? "")
  }
  if (no !== null)
    return (
      <Done kicker={no ? `Poptávka ${no}` : "Poptávka"} title="Díky, ozveme se!">
        <p className={s.p}>Do pár dní pošleme návrh termínu a ceny. Potvrzení jsme poslali e-mailem.</p>
      </Done>
    )
  return (
    <form className={s.form} noValidate onSubmit={(e) => { e.preventDefault(); void submit() }}>
      <section className={s.sec}>
        <FieldGrid>
          <Field id="iKind" wide label="Co poptáváš" value={f.v.kind} onChange={f.set("kind") as never} options={kinds} />
          <Field id="iName" label="Jméno" value={f.v.name} onChange={f.set("name")} invalid={f.err.name} shake={f.shake} error="Doplň jméno." />
          <Field id="iOrg" label="Škola / firma / spolek" hint="nepovinné" value={f.v.organization} onChange={f.set("organization")} />
          <Field id="iMail" type="email" label="E-mail" value={f.v.email} onChange={f.set("email")} invalid={f.err.email} shake={f.shake} error="Zkontroluj e-mail." />
          <Field id="iTel" type="tel" label="Telefon" hint="nepovinné" value={f.v.phone} onChange={f.set("phone")} />
          <Field id="iWish" label="Kdy" hint="např. květen, dopoledne" value={f.v.wish} onChange={f.set("wish")} />
          <Field id="iPeople" type="number" min={1} label="Kolik lidí" value={f.v.people} onChange={f.set("people")} />
          <Field id="iPlace" wide label="Kde" hint="nepovinné" value={f.v.place} onChange={f.set("place")} />
          <Field id="iMsg" wide multiline label="Zpráva" value={f.v.message} onChange={f.set("message") as never} />
        </FieldGrid>
        <input className={s.hp} tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.v.website} onChange={f.set("website")} name="website" />
      </section>
      <div className={s.foot}>
        <div>
          <small>Odpovíme</small>
          <b>do pár dní</b>
        </div>
        <button type="submit" className={cx(ui.cta, ui.ctaK)} disabled={busy}>
          {busy ? "Odesílám…" : "Odeslat poptávku"}
          <Arrow />
        </button>
      </div>
      {err && <p className={ui.formErr} role="alert">{err}</p>}
    </form>
  )
}
