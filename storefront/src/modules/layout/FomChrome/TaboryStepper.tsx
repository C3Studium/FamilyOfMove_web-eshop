"use client"

/*
 * Tábory — stejné velké okno jako Kroužky (Stepper.tsx).
 *
 *   01 Úvod     text a fakta vlevo, fotka nebo video vpravo
 *   02 Turnus   karty turnusů ze živé nabídky (termín, místo, cena, volná místa);
 *               pod vybranou kartou co tábor obsahuje a co s sebou
 *   03 Dítě     z účtu, nebo nové; bez účtu rodič + dítě + „zavolejte mi"
 *   04 Údaje    plavání, tričko, kontakty, zdraví (jen s účtem)
 *   05 Souhrn   cena (členská, je-li dítě v kroužku), souhlasy, storno, odeslat
 *
 * S účtem → přihláška (`POST /registrations`, kind „camp"); po odeslání jde
 * rovnou nahrát dokumenty k táboru. Bez účtu → poptávka „tábor" a vedoucí
 * dokončí přihlášku po telefonu (zdravotní údaje se do poptávky neposílají).
 */
import { useCallback, useEffect, useRef, useState } from "react"

import { createChild, getActivityOffer, register, sendInquiry, uploadCampDoc, type ApiCharge } from "@lib/data/activities"
import { fileToUpload } from "@modules/account/FomAccount/useArea"
import { Field, FieldGrid, ui } from "@modules/account/FomAccount/ui"

import { termRange, type Live, type LiveTerm } from "./activities"
import ChromeLink from "./ChromeLink"
import { loadLive } from "./liveOffer"
import { Bar, Card, Chk, Done, Empty, Intro, KidStep, Pane, Shell, checkKid, childOf, clearDraft, isMember, readDraft, saveDraft, k, kc, kidName, loadAccount, useKidForm, type Account, type AuthHooks } from "./Stepper"

type Camp = {
  id: string
  name: string
  kind: string
  from: string
  to: string
  place: string
  address?: string
  age?: string
  state: string
  price_amount: number
  member_price?: number | null
  deposit?: number | null
  daily_time?: string | null
  free: number
  includes?: string
  required_docs?: { key: string; title: string; note?: string }[]
  cancellation_tiers?: { days_before: number; fee_percent: number }[]
  tshirt_sizes?: string[]
  terms_version?: string | null
  info_sections?: { title: string; text: string }[]
}
type Term = LiveTerm & { camp?: Camp }
type Sent = { kind: "reg" | "inq"; no: string; state?: string; id?: string; charges?: ApiCharge[] }
type Step = "intro" | "term" | "kid" | "details" | "sum"

const LABEL: Record<Step, string> = { intro: "Úvod", term: "Turnus", kid: "Dítě", details: "Údaje", sum: "Souhrn" }

let cache: Promise<{ live: Live | null; terms: Term[] }> | null = null
async function loadAll(): Promise<NonNullable<Awaited<typeof cache>>> {
  const live = await loadLive()
  if (!live) throw new Error("offer")
  const base = live.tabory?.terms ?? []
  // Podrobnosti turnusů (členská cena, tričko, dokumenty, storno) — turnusů je pár.
  const terms = await Promise.all(
    base.map(async (t) => {
      const one = await getActivityOffer(t.id).catch(() => null)
      return { ...t, camp: one?.ok ? (one.data as unknown as Camp) : undefined }
    })
  )
  return { live, terms }
}

const spots = (free: number | null) => (free == null ? "volná místa" : free === 0 ? "plno · náhradník" : free === 1 ? "1 volné místo" : free < 5 ? `${free} volná místa` : `${free} volných míst`)
const dcs = (iso?: string | null) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString("cs-CZ", { day: "numeric", month: "numeric" }) : "")

export default function TaboryStepper({ active, onClose }: { active: boolean; onClose: () => void }) {
  const body = useRef<HTMLDivElement>(null)
  const [data, setData] = useState<(Awaited<ReturnType<typeof loadAll>> & { account: Account }) | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!active) return
    cache ??= loadAll()
    let live = true
    setFailed(false)
    cache
      .then(async (v) => {
        const account = await loadAccount()
        if (live) setData({ ...v, account })
      })
      .catch(() => {
        cache = null
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [active])

  const [step, setStep] = useState(0)
  const [dir, setDir] = useState<1 | -1>(1)
  const [termId, setTermId] = useState("")
  const [done, setDone] = useState<Sent | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const f = useKidForm()

  useEffect(() => {
    if (!active) return
    setStep(0)
    setDone(null)
    setErr("")
    // Návrat po registraci (ověřovací e-mail) nebo rozepsaná přihláška → stejný krok.
    const d = readDraft("tabory")
    if (d) {
      setTermId(String((d.extra as { termId?: string }).termId ?? ""))
      f.setV((p) => ({ ...p, ...d.form }))
      setStep(d.step)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  useEffect(() => {
    if (done) clearDraft()
  }, [done])

  const account = data?.account ?? null
  const guest = !account
  const flow: Step[] = guest ? ["intro", "term", "kid", "sum"] : ["intro", "term", "kid", "details", "sum"]
  const at = flow[Math.min(step, flow.length - 1)]
  const terms = data?.terms ?? []
  const term = terms.find((t) => t.id === termId)
  const camp = term?.camp
  const kid = account?.kids.find((x) => x.id === childOf(f, account))
  const member = isMember(kid) && !!camp?.member_price
  const price = camp ? (member ? camp.member_price! : camp.price_amount) : (term?.price_amount ?? null)
  const prereg = (camp?.state ?? term?.state) === "prereg"
  const ready = !!data && terms.length > 0

  /* Telefon rodiče na tábor předvyplnit z účtu. */
  useEffect(() => {
    if (account?.parent.phone && !f.v.parentPhone) f.setV((p) => ({ ...p, parentPhone: account.parent.phone }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account])

  const go = useCallback(
    (to: number) => {
      setDir(to > step ? 1 : -1)
      setStep(to)
      body.current?.scrollTo({ top: 0 })
    },
    [step]
  )

  const auth: AuthHooks = {
    save: () => saveDraft("tabory", step, { termId }, f),
    onAuthed: async () => {
      const acc = await loadAccount()
      if (!acc) return false
      setData((d) => d && { ...d, account: acc })
      if (f.v.first.trim()) f.setV((p) => ({ ...p, child: "new" }))
      return true
    },
  }

  const checkDetails = () =>
    f.check({
      swimmer: !f.v.swimmer,
      tshirt: !f.v.tshirt.trim(),
      parentPhone: f.v.parentPhone.trim().length < 9,
    } as never)

  const submit = async () => {
    setErr("")
    if (!term) return
    if (!f.check({ terms: !f.v.terms, health_processing: !guest && !f.v.health_processing } as never)) return
    const name = kidName(f, account)
    setBusy(true)
    try {
      if (guest) {
        const lines = [
          `Přihláška na tábor — ${term.name}, ${termRange(term)}, ${term.place}.`,
          `Dítě: ${name}${f.v.born ? `, nar. ${f.v.born}` : ""}.`,
          price != null ? `Cena podle ceníku: ${kc(price)}.` : "",
          "Rodič nemá účet — poslat vyplněnou přihlášku v PDF, změny jen zprávou nebo po telefonu.",
          `Souhlasy: fotky ${f.v.photo ? "ano" : "ne"}, kontakt rodičům ${f.v.share ? "ano" : "ne"}, podmínky ano.`,
          f.v.note.trim() ? `Poznámka: ${f.v.note.trim()}` : "",
        ].filter(Boolean)
        const r = await sendInquiry({
          kind: "camp",
          name: f.v.parent.trim(),
          email: f.v.email.trim(),
          phone: f.v.phone.trim(),
          people: 1,
          wish_date: `${term.name} · ${termRange(term)}`,
          place: term.place,
          message: lines.join("\n"),
          website: f.v.website,
          application: {
            child: { name, born: f.v.born, address: f.v.address, insurer: f.v.insurer, swimmer: f.v.swimmer, tshirt: f.v.tshirt },
            parent: { name: f.v.parent.trim(), email: f.v.email.trim(), phone: f.v.phone.trim() },
            parents: [
              { name: f.v.parent.trim(), phone: f.v.parentPhone || f.v.phone.trim(), email: f.v.email.trim() },
              ...(f.v.parent2.trim() ? [{ name: f.v.parent2.trim(), phone: f.v.parent2phone, email: null }] : []),
            ],
            contacts: f.v.contact.trim() ? [{ name: f.v.contact, rel: "", tel: f.v.contactTel }] : [],
            pickup: { alone: f.v.pickupAlone, persons: f.v.pickupPersons.trim() ? f.v.pickupPersons.split(",").map((x) => ({ name: x.trim(), rel: "" })) : [] },
            health: { allergies: f.v.allergies, medication: f.v.medication, restrictions: f.v.restrictions, diet: f.v.diet, note: f.v.healthNote },
            camp: {
              title: term.name,
              kind: camp?.kind === "day" ? "day" : "residential",
              from: camp?.from ?? null,
              to: camp?.to ?? null,
              place: term.place,
              daily_time: camp?.daily_time ?? "",
              docs: (camp?.required_docs ?? []).map((d) => ({ label: d.note ? `${d.title} — ${d.note}` : d.title, done: false })),
              tiers: (camp?.cancellation_tiers ?? []).map((t) => `${t.days_before} a méně dní před začátkem: ${t.fee_percent} % ceny`),
            },
            consents: { photo: f.v.photo, share: f.v.share, terms: true },
            note: f.v.note.trim(),
          },
        })
        if (!r.ok) return setErr(r.error)
        setDone({ kind: "inq", no: r.data.inquiry?.no ?? "" })
        return
      }
      let childId = childOf(f, account)
      let insurer = kid?.insurer ?? f.v.insurer
      const ch = kid ? { first: kid.first, last: kid.last, born: kid.born } : { first: f.v.first.trim(), last: f.v.last.trim(), born: f.v.born }
      if (childId === "new") {
        const c = await createChild({ ...ch, insurer: f.v.insurer, consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share } })
        if (!c.ok) return setErr(c.error)
        childId = c.data.kid.id
        insurer = f.v.insurer
        f.setV((p) => ({ ...p, child: childId }))
      }
      const r = await register({
        kind: "camp",
        child_id: childId,
        camp_id: term.id,
        terms_version: camp?.terms_version ?? null,
        insured_no: f.v.insured || undefined,
        consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share },
        application: {
          child: { ...ch, address: f.v.address, insurer, swimmer: f.v.swimmer, tshirt: f.v.tshirt },
          parents: [
            { name: account?.parent.name ?? "", phone: f.v.parentPhone, email: account?.parent.email ?? "" },
            ...(f.v.parent2.trim() ? [{ name: f.v.parent2, phone: f.v.parent2phone, email: null }] : []),
          ],
          contacts: f.v.contact.trim() ? [{ name: f.v.contact, rel: "", tel: f.v.contactTel }] : [],
          pickup: { alone: f.v.pickupAlone, persons: f.v.pickupPersons.trim() ? f.v.pickupPersons.split(",").map((x) => ({ name: x.trim(), rel: "" })) : [] },
          health: { allergies: f.v.allergies, medication: f.v.medication, restrictions: f.v.restrictions, diet: f.v.diet, note: f.v.healthNote },
          consents: { terms: f.v.terms, health_processing: f.v.health_processing, photo: f.v.photo, share: f.v.share },
          note: f.v.note,
        },
      })
      if (!r.ok) return setErr(r.error)
      setDone({ kind: "reg", no: r.data.registration.no, state: r.data.registration.state, id: r.data.registration.id, charges: r.data.charges })
    } finally {
      setBusy(false)
    }
  }

  const next = () => {
    if (at === "kid") return checkKid(f, account) && go(step + 1)
    if (at === "details") return checkDetails() && go(step + 1)
    if (at === "sum") return void submit()
    go(step + 1)
  }

  const kicker = String(step + 1).padStart(2, "0")
  const canNext = at === "term" ? !!term : at === "intro" ? ready : true

  return (
    <Shell
      id="fom-tabory-title"
      active={active}
      onClose={onClose}
      kicker={prereg ? "Předregistrace · léto" : "Přihláška · léto"}
      title="Tábory"
      brush="týden venku s partou"
      labels={done ? null : flow.map((s) => LABEL[s])}
      step={step}
      onStep={go}
      bodyRef={body}
      bar={
        !done && (at === "intro" || ready) ? (
          <Bar
            back={step ? "Zpět" : "Zavřít"}
            onBack={() => (step ? go(step - 1) : onClose())}
            next={at === "intro" ? "Vybrat termín" : at === "sum" ? (guest ? "Odeslat žádost" : prereg ? "Odeslat předregistraci" : "Odeslat přihlášku") : "Pokračovat"}
            onNext={next}
            disabled={!canNext}
            busy={busy}
          >
            {at === "intro" ? (
              !data && !failed ? "Načítám turnusy…" : null
            ) : (
              <>
                {term ? `${term.name} · ${termRange(term)}` : "—"}
                {price != null && <b>{kc(price)}</b>}
              </>
            )}
          </Bar>
        ) : null
      }
    >
      {done ? (
        <CampDone done={done} camp={camp} account={!!account} onClose={onClose} />
      ) : at === "intro" ? (
        <div key="intro" className={k.pane} data-dir={dir}>
          <Intro
            which="tabory"
            live={data?.live ?? null}
            cta={{ label: ready ? "Vybrat termín" : failed || data ? "Zatím bez turnusů" : "Načítám turnusy…", onClick: () => go(1), disabled: !ready }}
          />
          {failed && (
            <p className={k.warn} role="status">
              Turnusy se teď nepodařilo načíst. Zkus to prosím za chvíli, nebo nám <ChromeLink to="/podpora?aktivita=tabory#napis-nam">napiš</ChromeLink>.
            </p>
          )}
          {data && !terms.length && (
            <p className={k.warn} role="status">
              Turnusy na letošní léto ještě nejsou vypsané. Chceš vědět, až otevřeme? <ChromeLink to="/podpora?aktivita=tabory#napis-nam">Napiš nám</ChromeLink>.
            </p>
          )}
        </div>
      ) : !ready ? (
        <Empty>Načítám tábory…</Empty>
      ) : (
        <div key={at} className={k.pane} data-dir={dir}>
          {at === "term" && (
            <Pane kicker={kicker} title="Kdy pojedeš?" note="Vyber turnus. Plný turnus jde vybrat taky — přihlásíme tě mezi náhradníky.">
              <div className={k.cards} data-count={terms.length}>
                {terms.map((t, i) => {
                  const c = t.camp
                  return (
                    <Card
                      key={t.id}
                      tone={(["cream", "yellow", "black"] as const)[i % 3]}
                      tilt={(i % 2 ? 1 : -1) * (0.8 + (i % 3) * 0.3)}
                      on={termId === t.id}
                      off={t.free === 0}
                      onClick={() => setTermId(t.id)}
                      label={t.kind}
                      big={termRange(t)}
                      sub={t.name}
                      meta={
                        <>
                          {[t.place, t.age].filter(Boolean).join(" · ")}
                          {c?.daily_time ? <br /> : null}
                          {c?.daily_time ? `denně ${c.daily_time}` : null}
                        </>
                      }
                      price={kc(t.price_amount ?? c?.price_amount) ?? t.price}
                      foot={c?.member_price ? `člen kroužku ${kc(c.member_price)} · ${spots(t.free)}` : spots(t.free)}
                      tick={t.free === 0 ? "náhradník →" : undefined}
                    />
                  )
                })}
              </div>
              {term && (
                <div className={k.campInfo}>
                  <h4>{term.name}</h4>
                  {camp?.includes && <p>{camp.includes}</p>}
                  <dl>
                    <div>
                      <dt>Kdy</dt>
                      <dd>
                        {termRange(term)}
                        {camp?.daily_time ? ` · ${camp.daily_time}` : ""}
                      </dd>
                    </div>
                    <div>
                      <dt>Kde</dt>
                      <dd>{camp?.address || term.place}</dd>
                    </div>
                    {camp?.deposit ? (
                      <div>
                        <dt>Záloha</dt>
                        <dd>{kc(camp.deposit)} drží místo, zbytek před táborem</dd>
                      </div>
                    ) : null}
                    {camp?.required_docs?.length ? (
                      <div>
                        <dt>S sebou</dt>
                        <dd>{camp.required_docs.map((d) => d.title + (d.note ? ` (${d.note})` : "")).join(", ")}</dd>
                      </div>
                    ) : null}
                  </dl>
                  {(camp?.info_sections ?? []).map((x) => (
                    <p key={x.title}>
                      <b>{x.title}:</b> {x.text}
                    </p>
                  ))}
                </div>
              )}
            </Pane>
          )}

          {at === "kid" && (
            <Pane
              kicker={kicker}
              title="Kdo pojede?"
              note={guest ? "Účet mít nemusíš — přihláška platí stejně a pošleme ti ji vyplněnou v PDF. Bez účtu ale změny řešíme jen zprávou nebo po telefonu." : "Vyber dítě z účtu, nebo přidej nové. Děti z kroužku mají členskou cenu."}
            >
              <KidStep f={f} account={account} call="Nemám účet — přihlášku mi pošlete vyplněnou, změny vyřešíme zprávou nebo po telefonu" auth={auth} />
            </Pane>
          )}

          {at === "details" && (
            <Pane kicker={kicker} title="Údaje na tábor" note="Vedoucí je potřebuje před odjezdem. Změnit je jde později v účtu.">
              <div className={k.form}>
                <h4 className={k.formHead}>Dítě</h4>
                <FieldGrid>
                  <Field id="tAddr" wide label="Bydliště dítěte" value={f.v.address} onChange={f.set("address")} />
                  <Field
                    id="tSwim"
                    label="Plave"
                    value={f.v.swimmer}
                    onChange={f.set("swimmer") as never}
                    invalid={f.err.swimmer}
                    shake={f.shake}
                    error="Vyber."
                    options={[{ value: "", label: "Vyber…" }, { value: "yes", label: "Ano" }, { value: "partly", label: "Částečně" }, { value: "no", label: "Ne" }]}
                  />
                  {camp?.tshirt_sizes?.length ? (
                    <Field
                      id="tTee"
                      label="Velikost trička"
                      value={f.v.tshirt}
                      onChange={f.set("tshirt") as never}
                      invalid={f.err.tshirt}
                      shake={f.shake}
                      error="Vyber velikost."
                      options={[{ value: "", label: "Vyber…" }, ...camp.tshirt_sizes.map((x) => ({ value: x, label: x }))]}
                    />
                  ) : (
                    <Field id="tTee" label="Velikost trička" hint="např. 134 nebo S" value={f.v.tshirt} onChange={f.set("tshirt")} invalid={f.err.tshirt} shake={f.shake} error="Doplň velikost." />
                  )}
                  <Field id="tIns" label="Číslo pojištěnce" hint="pro lékaře na táboře" inputMode="numeric" value={f.v.insured} onChange={f.set("insured")} />
                </FieldGrid>
                <h4 className={k.formHead}>Rodiče a kontakt v nouzi</h4>
                <FieldGrid>
                  <Field id="tP1" label="Rodič" value={account?.parent.name ?? ""} disabled />
                  <Field id="tP1t" type="tel" label="Telefon" value={f.v.parentPhone} onChange={f.set("parentPhone")} invalid={f.err.parentPhone} shake={f.shake} error="Doplň telefon." />
                  <Field id="tP2" label="Druhý rodič" hint="nepovinné" value={f.v.parent2} onChange={f.set("parent2")} />
                  <Field id="tP2t" type="tel" label="Jeho telefon" value={f.v.parent2phone} onChange={f.set("parent2phone")} />
                  <Field id="tC" label="Kontakt v nouzi" hint="babička, soused…" value={f.v.contact} onChange={f.set("contact")} />
                  <Field id="tCt" type="tel" label="Telefon" value={f.v.contactTel} onChange={f.set("contactTel")} />
                </FieldGrid>
                {(camp?.kind ?? term?.kind) === "příměstský" && (
                  <>
                    <Chk f={f} name="pickupAlone">
                      Dítě může odcházet domů samo
                    </Chk>
                    <FieldGrid>
                      <Field id="tPick" wide label="Kdo smí dítě vyzvedávat" hint="jména oddělená čárkou" value={f.v.pickupPersons} onChange={f.set("pickupPersons")} />
                    </FieldGrid>
                  </>
                )}
                <h4 className={k.formHead}>Zdraví</h4>
                <FieldGrid>
                  <Field id="tA" label="Alergie" value={f.v.allergies} onChange={f.set("allergies")} />
                  <Field id="tM" label="Léky" value={f.v.medication} onChange={f.set("medication")} />
                  <Field id="tR" label="Omezení" value={f.v.restrictions} onChange={f.set("restrictions")} />
                  <Field id="tD" label="Strava" value={f.v.diet} onChange={f.set("diet")} />
                  <Field id="tN" wide multiline label="Co by měl vedoucí vědět" value={f.v.healthNote} onChange={f.set("healthNote") as never} />
                </FieldGrid>
              </div>
            </Pane>
          )}

          {at === "sum" && term && (
            <Pane
              kicker={kicker}
              title="Shrnutí"
              note={
                guest
                  ? "Pošleme žádost vedoucímu. Ozve se do dvou pracovních dnů a přihlášku dokončíte po telefonu."
                  : prereg
                    ? "Předregistrace drží místo. Zatím nic neplatíš — až otevřeme platby, pošleme zálohu."
                    : "Po odeslání najdeš platbu v účtu a hned můžeš nahrát dokumenty."
              }
            >
              <div className={k.summary}>
                <dl>
                  <div>
                    <dt>Dítě</dt>
                    <dd>{kidName(f, account) || "—"}</dd>
                  </div>
                  <div>
                    <dt>Tábor</dt>
                    <dd>
                      {term.name} · {term.kind}
                    </dd>
                  </div>
                  <div>
                    <dt>Kdy</dt>
                    <dd>{termRange(term)}</dd>
                  </div>
                  <div>
                    <dt>Kde</dt>
                    <dd>{camp?.address || term.place}</dd>
                  </div>
                  {camp?.deposit ? (
                    <div>
                      <dt>Záloha</dt>
                      <dd>{kc(camp.deposit)}</dd>
                    </div>
                  ) : null}
                  <div className={k.total}>
                    <dt>Cena</dt>
                    <dd>
                      {kc(price) ?? "po domluvě"}
                      {member && <small className={k.member}>členská cena · běžně {kc(camp?.price_amount)}</small>}
                      {!member && camp?.member_price ? <small className={k.member}>děti z kroužku {kc(camp.member_price)}</small> : null}
                    </dd>
                  </div>
                </dl>
                <div className={k.form}>
                  <Chk f={f} name="photo">
                    Fotky z tábora smíme zveřejnit
                  </Chk>
                  <Chk f={f} name="share">
                    Kontakt smíme dát ostatním rodičům (spolujízdy)
                  </Chk>
                  {!guest && (
                    <Chk f={f} name="health_processing">
                      Souhlasím se zpracováním údajů o zdraví dítěte pro účely tábora
                    </Chk>
                  )}
                  <Chk f={f} name="terms">
                    Souhlasím s <ChromeLink to="/smluvni-podminky">podmínkami</ChromeLink>
                    {camp?.cancellation_tiers?.length ? ` (storno: ${camp.cancellation_tiers.map((t) => `${t.days_before} dní předem ${t.fee_percent} %`).join(", ")})` : ""}
                  </Chk>
                  <FieldGrid>
                    <Field id="tNote" wide multiline label="Poznámka pro vedoucího" hint="nepovinné" value={f.v.note} onChange={f.set("note") as never} />
                  </FieldGrid>
                </div>
              </div>
              {err && (
                <p className={ui.formErr} role="alert">
                  {err}
                </p>
              )}
            </Pane>
          )}
        </div>
      )}
    </Shell>
  )
}

/* ── hotovo + dokumenty k táboru ───────────────────────────────────── */

function CampDone({ done, camp, account, onClose }: { done: Sent; camp?: Camp; account: boolean; onClose: () => void }) {
  const msg =
    done.kind === "inq"
      ? "Žádost máme. Vedoucí se ozve do dvou pracovních dnů a přihlášku dokončíte po telefonu."
      : ({
          submitted: "Přihlášku máme. Do pár dní ji potvrdíme a pošleme platební údaje e-mailem.",
          confirmed: "Přihláška je potvrzená. Platbu najdeš v účtu v Platbách — kartou, QR kódem nebo převodem.",
          waitlist: "Turnus je teď plný, jsi mezi náhradníky. Jakmile se uvolní místo, ozveme se.",
          prereg: "Předregistrace je uložená. Zatím nic neplať — až otevřeme platby, pošleme zálohu.",
        } as Record<string, string>)[done.state ?? ""] ?? "Přihláška je uložená."
  const docs = done.kind === "reg" && done.id ? (camp?.required_docs ?? []) : []
  const charges = done.charges ?? []
  return (
    <Done
      no={done.no ? `${done.kind === "inq" ? "Žádost" : "Přihláška"} ${done.no}` : "Odesláno"}
      msg={msg}
      actions={
        <>
          <button type="button" className={k.back} onClick={onClose}>
            Zavřít
          </button>
          <ChromeLink to={account ? (charges.length ? "/account/platby" : "/account") : "/account"} className={k.next}>
            {account ? (charges.length ? "Do účtu k platbě →" : "Do účtu →") : "Založit účet →"}
          </ChromeLink>
        </>
      }
    >
      {charges.length > 0 && (
        <ul className={k.charges}>
          {charges.map((c) => (
            <li key={c.no}>
              <span>{c.title}</span>
              <b>{kc(c.amount)}</b>
              <small>
                {c.vs ? `VS ${c.vs}` : ""}
                {c.due ? ` · splatné ${dcs(c.due)}` : ""}
              </small>
            </li>
          ))}
        </ul>
      )}
      {docs.length > 0 && done.id && <Docs registration={done.id} docs={docs} />}
    </Done>
  )
}

/** Dokumenty k táboru rovnou po odeslání (jinak později v účtu → Přehled). */
function Docs({ registration, docs }: { registration: string; docs: { key: string; title: string; note?: string }[] }) {
  const [state, setState] = useState<Record<string, "busy" | "ok" | string>>({})
  const upload = async (key: string, file?: File) => {
    if (!file) return
    setState((s) => ({ ...s, [key]: "busy" }))
    const r = await uploadCampDoc(registration, key, await fileToUpload(file)).catch(() => null)
    setState((s) => ({ ...s, [key]: r?.ok ? "ok" : (r && !r.ok ? r.error : "Nahrání se nepovedlo.") }))
  }
  return (
    <section className={k.docs} aria-label="Dokumenty k táboru">
      <h4>Dokumenty k táboru</h4>
      <p>Nahraj je teď, nebo kdykoli později v účtu.</p>
      <ul>
        {docs.map((d) => {
          const s = state[d.key]
          return (
            <li key={d.key} data-ok={s === "ok" || undefined}>
              <span>
                <b>{d.title}</b>
                {d.note && <small>{d.note}</small>}
                {s && s !== "busy" && s !== "ok" && <small role="alert">{s}</small>}
              </span>
              <label className={k.upload}>
                <input type="file" accept="image/*,application/pdf" onChange={(e) => void upload(d.key, e.target.files?.[0])} disabled={s === "busy" || s === "ok"} />
                {s === "busy" ? "Nahrávám…" : s === "ok" ? "✓ Nahráno" : "Nahrát"}
              </label>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
