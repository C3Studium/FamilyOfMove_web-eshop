"use client"

/*
 * Kroužky — velké okno přes celou obrazovku s průvodcem přihlášky
 * (zadání 12. 12. 2026: „stepper" místo malého okna aktivity).
 *
 *   01 Plán     pololetí / celý rok (u pololetí i které)
 *   02 Dny      1× nebo 2× týdně
 *   03 Čas      karty tréninků (St 16, St 17, Čt 16, Čt 17 …) ze živé nabídky;
 *               1 den = jedna karta, ostatní zamčené; 2 dny = jedna karta na den
 *   04 Dítě     z účtu, nebo nové; bez účtu rodič + dítě + „zavolejte mi"
 *   05 Souhrn   cena, souhlasy, odeslat
 *
 * S účtem a časy z jedné skupiny → přihláška (`POST /registrations`).
 * Bez účtu nebo s časy ze dvou skupin → poptávka „kroužek" (Studio → Poptávky),
 * trenér dítě zapíše po telefonu. Backend drží přihlášku vždy v jedné skupině.
 */
import Image from "next/image"
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"

import {
  createChild,
  getActivitiesAccount,
  getActivitiesOffer,
  getActivityOffer,
  register,
  sendInquiry,
  type ApiKid,
} from "@lib/data/activities"
import { retrieveCustomer } from "@lib/data/customer"
import { mailOk, useForm } from "@modules/account/FomAccount/useForm"
import { Field, FieldGrid, cx, ui } from "@modules/account/FomAccount/ui"

import ChromeLink from "./ChromeLink"
import { useFocusTrap, usePresence } from "./hooks"

import k from "./krouzky.module.scss"

const DAY_LONG = ["pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota", "neděle"]
const DAY = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"]
const kc = (n: number | null | undefined) => (n == null ? null : `${n.toLocaleString("cs-CZ")} Kč`)

type Slot = { id: string; day: number; from: string; to: string; free: number | null }
type Price = { term: number | null; year: number | null }
type Group = { id: string; name: string; age?: string; place: string; venue?: string; coach?: string | null; slots: Slot[]; prices: Record<string, Price>; terms_version?: string | null }
type Period = { key: "h1" | "h2" | "year"; label: string; from: string; to: string }
type Insurer = { code: string; short: string; name: string }

/** Jeden trénink = slot + jeho skupina (karta v kroku 03). */
type Pick = Slot & { group: Group }

type Plan = "term" | "year"
type Account = { kids: ApiKid[]; insurers: Insurer[]; parent: { name: string; email: string; phone: string } } | null

/** Účet rodiče (děti, pojišťovny, kontakt); host = null. */
async function loadAccount(): Promise<Account> {
  const acc = await getActivitiesAccount()
  if (!acc.ok) return null
  const c = await retrieveCustomer().catch(() => null)
  return {
    kids: acc.data.dataset.kids,
    insurers: acc.data.dataset.insurers,
    parent: { name: [c?.first_name, c?.last_name].filter(Boolean).join(" "), email: c?.email ?? "", phone: c?.phone ?? "" },
  }
}

const STEPS = ["Plán", "Dny", "Čas", "Dítě", "Souhrn"] as const

let cache: Promise<{ groups: Group[]; periods: Period[]; season: string; account: Account }> | null = null
async function loadAll() {
  const r = await getActivitiesOffer()
  const groups = ((r.ok ? (r.data as { krouzky?: { groups?: Group[] } }).krouzky?.groups : null) ?? []) as Group[]
  let periods: Period[] = []
  let season = ""
  if (groups[0]) {
    const one = await getActivityOffer(groups[0].id)
    if (one.ok) {
      const d = one.data as { periods?: Period[]; season?: { code?: string } }
      periods = d.periods ?? []
      season = d.season?.code ?? ""
    }
  }
  return { groups, periods, season, account: null as Account }
}

export default function KrouzkyStepper({ active, onClose }: { active: boolean; onClose: () => void }) {
  const { mounted, on } = usePresence(active, 700)
  const ref = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, active)

  const [data, setData] = useState<Awaited<ReturnType<typeof loadAll>> | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!active) return
    // Účet se mohl mezitím změnit (přihlášení) — nabídka jednou, účet při každém otevření.
    cache ??= loadAll()
    let live = true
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
  const [plan, setPlan] = useState<Plan | null>(null)
  const [period, setPeriod] = useState<string>("")
  const [days, setDays] = useState<1 | 2 | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [done, setDone] = useState<null | { kind: "reg" | "inq"; no: string; state?: string }>(null)
  const kidForm = useKidForm()

  /* Nové otevření = čistý průvodce (po odeslání i po zavření). */
  useEffect(() => {
    if (!active) return
    setStep(0)
    setDone(null)
    const t = window.setTimeout(() => ref.current?.querySelector<HTMLElement>("[data-first]")?.focus({ preventScroll: true }), 80)
    return () => window.clearTimeout(t)
  }, [active])

  const groups = data?.groups ?? []
  const prices = groups[0]?.prices ?? {}
  const picks: Pick[] = useMemo(
    () =>
      groups
        .flatMap((g) => g.slots.map((s) => ({ ...s, group: g })))
        .sort((a, b) => a.day - b.day || a.from.localeCompare(b.from)),
    [groups]
  )
  const chosen = picks.filter((p) => picked.includes(p.id))
  const mixed = new Set(chosen.map((p) => p.group.id)).size > 1
  const termPeriods = (data?.periods ?? []).filter((p) => p.key !== "year")
  const yearPeriod = (data?.periods ?? []).find((p) => p.key === "year")
  const price = plan && days ? (prices[String(days)]?.[plan] ?? null) : null

  const go = useCallback((to: number) => {
    setDir(to > step ? 1 : -1)
    setStep(to)
    body.current?.scrollTo({ top: 0 })
  }, [step])

  const canNext = [
    !!plan && (plan === "year" || !termPeriods.length || !!period),
    !!days,
    chosen.length === days,
    true,
    true,
  ][step]

  const choosePlan = (p: Plan) => {
    setPlan(p)
    if (p === "term" && !period) setPeriod(termPeriods[0]?.key ?? "")
  }
  const chooseDays = (n: 1 | 2) => {
    setDays(n)
    if (picked.length > n) setPicked([])
  }
  /** 1 den: jediná karta, ostatní zamčené. 2 dny: jedna karta na den v týdnu. */
  const locked = (p: Pick) => {
    if (picked.includes(p.id) || !days) return false
    if (chosen.length >= days) return true
    return days === 2 && chosen.some((c) => c.day === p.day)
  }
  const toggle = (p: Pick) => {
    if (picked.includes(p.id)) return setPicked(picked.filter((x) => x !== p.id))
    if (locked(p)) return
    setPicked([...picked, p.id])
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault()
      onClose()
    }
  }

  if (!mounted) return null

  return (
    <div className={k.layer} data-on={on || undefined}>
      <div className={k.backdrop} aria-hidden="true" />
      <div
        ref={ref}
        className={k.sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby="fom-krouzky-title"
        onKeyDown={onKey}
      >
        <header className={k.top}>
          <div className={k.titles}>
            <small>Přihláška · {data?.season ? `školní rok ${data.season}` : "celý školní rok"}</small>
            <h2 id="fom-krouzky-title">Kroužky</h2>
            <span className={k.brush} aria-hidden="true">
              pohyb každý týden
            </span>
          </div>
          <button type="button" className={k.x} aria-label="Zavřít" onClick={onClose} data-first>
            ✕
          </button>
        </header>

        {!done && (
          <ol className={k.steps} aria-label="Kroky přihlášky">
            {STEPS.map((label, i) => (
              <li key={label} data-state={i === step ? "now" : i < step ? "done" : undefined}>
                <button type="button" disabled={i > step} onClick={() => i < step && go(i)} aria-current={i === step ? "step" : undefined}>
                  <i>{String(i + 1).padStart(2, "0")}</i>
                  <span>{label}</span>
                </button>
              </li>
            ))}
          </ol>
        )}

        <div ref={body} className={k.body} data-lenis-prevent>
          {failed ? (
            <Empty>
              Nabídku kroužků se teď nepodařilo načíst. Zkus to prosím za chvíli, nebo nám{" "}
              <ChromeLink to="/podpora?aktivita=krouzky#napis-nam">napiš</ChromeLink>.
            </Empty>
          ) : !data ? (
            <div className={k.loading} aria-live="polite">
              Načítám kroužky…
            </div>
          ) : done ? (
            <Done done={done} plan={plan} account={!!data.account} onClose={onClose} />
          ) : !groups.length ? (
            <Empty>
              Kroužky na tento rok teď nejsou otevřené. Chceš vědět, až otevřeme? <ChromeLink to="/podpora?aktivita=krouzky#napis-nam">Napiš nám</ChromeLink>.
            </Empty>
          ) : (
            <div key={step} className={k.pane} data-dir={dir}>
              {step === 0 && (
                <Pane kicker="01" title="Jak chceš platit?" note="Cena je za jedno dítě. Celý rok vyjde levněji.">
                  <div className={k.cards} data-count="2">
                    {(["term", "year"] as Plan[]).map((p, i) => {
                      const lo = prices["1"]?.[p]
                      const hi = prices["2"]?.[p]
                      return (
                        <Card
                          key={p}
                          tone={i ? "yellow" : "cream"}
                          tilt={i ? 1.2 : -1}
                          on={plan === p}
                          onClick={() => choosePlan(p)}
                          big={p === "term" ? "Pololetí" : "Celý rok"}
                          sub={p === "term" ? "září–leden nebo únor–červen" : yearPeriod ? yearPeriod.label : "září–červen"}
                          price={lo != null ? `od ${kc(lo)}` : "cena po domluvě"}
                          foot={hi != null ? `2× týdně ${kc(hi)}` : undefined}
                          img={i ? "/fom/home/aktivity/krouzky.jpg" : undefined}
                        />
                      )
                    })}
                  </div>
                  {plan === "term" && termPeriods.length > 1 && (
                    <div className={k.chips} role="radiogroup" aria-label="Které pololetí">
                      {termPeriods.map((p) => (
                        <button key={p.key} type="button" role="radio" aria-checked={period === p.key} className={k.chip} onClick={() => setPeriod(p.key)}>
                          {p.label}
                        </button>
                      ))}
                    </div>
                  )}
                </Pane>
              )}

              {step === 1 && (
                <Pane kicker="02" title="Kolikrát týdně?" note="Trénujeme ve středu a ve čtvrtek. Dny se dají později změnit v účtu nebo po telefonu.">
                  <div className={k.cards} data-count="2">
                    {([1, 2] as const).map((n, i) => (
                      <Card
                        key={n}
                        tone={i ? "black" : "cream"}
                        tilt={i ? 1 : -1.4}
                        on={days === n}
                        onClick={() => chooseDays(n)}
                        big={n === 1 ? "1× týdně" : "2× týdně"}
                        sub={n === 1 ? "středa nebo čtvrtek" : "středa i čtvrtek"}
                        price={plan ? (kc(prices[String(n)]?.[plan]) ?? "cena po domluvě") : undefined}
                        foot={plan === "year" ? "za celý rok" : "za pololetí"}
                      />
                    ))}
                  </div>
                </Pane>
              )}

              {step === 2 && (
                <Pane
                  kicker="03"
                  title={days === 2 ? "Vyber čas na oba dny" : "Vyber den a čas"}
                  note={
                    days === 2
                      ? "Jeden trénink ve středu a jeden ve čtvrtek. Čas můžeš později upravit v účtu nebo po telefonu."
                      : "Vyber jeden trénink. Ostatní se zamknou, dokud výběr nezrušíš."
                  }
                >
                  <div className={k.slots}>
                    {picks.map((p, i) => {
                      const on = picked.includes(p.id)
                      const off = locked(p)
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className={k.slot}
                          aria-pressed={on}
                          aria-disabled={off || undefined}
                          data-on={on || undefined}
                          data-off={off || undefined}
                          data-full={p.free === 0 || undefined}
                          style={{ "--tilt": `${(i % 2 ? 1 : -1) * (0.6 + (i % 3) * 0.3)}deg` } as React.CSSProperties}
                          onClick={() => toggle(p)}
                        >
                          <span className={k.slotDay}>{DAY[p.day]}</span>
                          <span className={k.slotTime}>{p.from}</span>
                          <span className={k.slotMeta}>
                            <b>{p.group.name}</b>
                            {p.group.age ? ` · ${p.group.age}` : ""}
                            <br />
                            {DAY_LONG[p.day]} {p.from}–{p.to}
                          </span>
                          <span className={k.slotFree}>{p.free === 0 ? "plno · náhradník" : p.free == null ? "volná místa" : p.free < 5 ? `${p.free} volná místa` : `${p.free} volných míst`}</span>
                          {on && <span className={k.tick} aria-hidden="true">✓</span>}
                        </button>
                      )
                    })}
                  </div>
                  {mixed && (
                    <p className={k.warn} role="status">
                      Každý čas patří jiné skupině ({chosen.map((c) => c.group.name).join(" + ")}). Takovou kombinaci potvrdí trenér po telefonu — přihlášku pošleme jako žádost.
                    </p>
                  )}
                </Pane>
              )}

              {(step === 3 || step === 4) && plan && days && (
                <Finish
                  form={kidForm}
                  step={step}
                  account={data.account}
                  plan={plan}
                  period={plan === "year" ? "year" : period || termPeriods[0]?.key || "h1"}
                  periodLabel={plan === "year" ? (yearPeriod?.label ?? "Celý rok") : (termPeriods.find((p) => p.key === period)?.label ?? "Pololetí")}
                  days={days}
                  chosen={chosen}
                  mixed={mixed}
                  price={price}
                  onNext={() => go(4)}
                  onBack={() => go(3)}
                  onDone={setDone}
                />
              )}
            </div>
          )}
        </div>

        {data && !done && groups.length > 0 && step < 3 && (
          <footer className={k.bar}>
            <button type="button" className={k.back} onClick={() => (step ? go(step - 1) : onClose())}>
              ← {step ? "Zpět" : "Zavřít"}
            </button>
            <span className={k.sum}>
              {plan ? (plan === "year" ? "Celý rok" : "Pololetí") : "—"}
              {days ? ` · ${days}× týdně` : ""}
              {chosen.length ? ` · ${chosen.map((c) => `${DAY[c.day]} ${c.from}`).join(" + ")}` : ""}
              {price != null && <b>{kc(price)}</b>}
            </span>
            <button type="button" className={k.next} disabled={!canNext} onClick={() => go(step + 1)}>
              Pokračovat →
            </button>
          </footer>
        )}
      </div>
    </div>
  )
}

function Pane({ kicker, title, note, children }: { kicker: string; title: string; note?: string; children: ReactNode }) {
  return (
    <section className={k.paneIn}>
      <div className={k.head}>
        <i>{kicker}</i>
        <h3>{title}</h3>
        {note && <p>{note}</p>}
      </div>
      {children}
    </section>
  )
}

function Card({
  tone,
  tilt,
  on,
  onClick,
  big,
  sub,
  price,
  foot,
  img,
}: {
  tone: "cream" | "yellow" | "black"
  tilt: number
  on: boolean
  onClick: () => void
  big: string
  sub: string
  price?: string
  foot?: string
  img?: string
}) {
  return (
    <button
      type="button"
      className={k.card}
      data-tone={tone}
      data-on={on || undefined}
      aria-pressed={on}
      style={{ "--tilt": `${tilt}deg` } as React.CSSProperties}
      onClick={onClick}
    >
      {img && (
        <span className={k.cardPic} aria-hidden="true">
          <Image src={img} alt="" fill sizes="(min-width: 900px) 420px, 90vw" />
        </span>
      )}
      <span className={k.tape} aria-hidden="true" />
      <span className={k.cardBig}>{big}</span>
      <span className={k.cardSub}>{sub}</span>
      {price && <span className={k.cardPrice}>{price}</span>}
      {foot && <span className={k.cardFoot}>{foot}</span>}
      <span className={k.cardTick} aria-hidden="true">
        {on ? "✓ vybráno" : "vybrat →"}
      </span>
    </button>
  )
}

function Empty({ children }: { children: ReactNode }) {
  return <p className={k.empty}>{children}</p>
}

/* ── 04 Dítě + 05 Souhrn ─────────────────────────────────────────────── */

/** Formulář kroků 04–05 žije v průvodci, ne v kroku — přepnutí kroku ho nesmí vymazat. */
function useKidForm() {
  return useForm({
    child: "",
    first: "",
    last: "",
    born: "",
    insurer: "",
    parent: "",
    email: "",
    phone: "",
    call: false as boolean,
    photo: true as boolean,
    alone: false as boolean,
    share: true as boolean,
    terms: false as boolean,
    note: "",
    website: "",
  })
}
type KidForm = ReturnType<typeof useKidForm>

function Finish({
  form,
  step,
  account,
  plan,
  period,
  periodLabel,
  days,
  chosen,
  mixed,
  price,
  onNext,
  onBack,
  onDone,
}: {
  step: number
  account: Account
  plan: Plan
  period: string
  periodLabel: string
  days: 1 | 2
  chosen: Pick[]
  mixed: boolean
  price: number | null
  onNext: () => void
  onBack: () => void
  onDone: (d: { kind: "reg" | "inq"; no: string; state?: string }) => void
  form: KidForm
}) {
  const kids = account?.kids ?? []
  const f = form
  /* Výchozí dítě: první z účtu, jinak nové (účet se načte až po otevření). */
  const child = f.v.child || kids[0]?.id || "new"
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const guest = !account
  const kid = kids.find((x) => x.id === child)
  const childName = kid ? `${kid.first} ${kid.last}` : `${f.v.first} ${f.v.last}`.trim()
  const when = chosen.map((c) => `${DAY_LONG[c.day]} ${c.from}–${c.to} (${c.group.name})`).join(" + ")
  const asInquiry = guest || mixed

  const checkChild = () => {
    const newKid = child === "new" || guest
    return f.check({
      first: newKid && !f.v.first.trim(),
      last: newKid && !f.v.last.trim(),
      born: newKid && !f.v.born,
      insurer: !guest && child === "new" && !f.v.insurer,
      parent: guest && !f.v.parent.trim(),
      email: guest && !mailOk(f.v.email),
      phone: guest && f.v.phone.trim().length < 9,
      call: guest && !f.v.call,
    } as never)
  }

  const submit = async () => {
    setErr("")
    if (!f.check({ terms: !f.v.terms } as never)) return
    setBusy(true)
    try {
      if (asInquiry) {
        const lines = [
          `Přihláška na kroužek — ${plan === "year" ? "celý rok" : "pololetí"} (${periodLabel}), ${days}× týdně.`,
          `Čas: ${when}.`,
          `Dítě: ${childName}${f.v.born || kid?.born ? `, nar. ${f.v.born || kid?.born}` : ""}.`,
          price != null ? `Cena podle ceníku: ${kc(price)}.` : "",
          mixed ? "Časy jsou ze dvou skupin — potvrdit po telefonu." : "",
          guest ? "Rodič nemá účet — prosí o zavolání." : "",
          `Souhlasy: fotky ${f.v.photo ? "ano" : "ne"}, odchod sám ${f.v.alone ? "ano" : "ne"}, kontakt rodičům ${f.v.share ? "ano" : "ne"}, podmínky ano.`,
          f.v.note.trim() ? `Poznámka: ${f.v.note.trim()}` : "",
        ].filter(Boolean)
        const r = await sendInquiry({
          kind: "club",
          name: guest ? f.v.parent.trim() : account?.parent.name || childName,
          email: guest ? f.v.email.trim() : (account?.parent.email ?? ""),
          phone: guest ? f.v.phone.trim() : account?.parent.phone || undefined,
          people: 1,
          wish_date: chosen.map((c) => `${DAY[c.day]} ${c.from}`).join(" + "),
          message: lines.join("\n"),
          website: f.v.website,
        })
        if (!r.ok) return setErr(r.error)
        onDone({ kind: "inq", no: r.data.inquiry?.no ?? "" })
        return
      }
      let childId = child
      if (childId === "new") {
        const c = await createChild({
          first: f.v.first.trim(),
          last: f.v.last.trim(),
          born: f.v.born,
          insurer: f.v.insurer,
          consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share },
        })
        if (!c.ok) return setErr(c.error)
        childId = c.data.kid.id
      }
      const g = chosen[0].group
      const r = await register({
        kind: "club",
        child_id: childId,
        group_id: g.id,
        slot_ids: chosen.map((c) => c.id),
        plan,
        period,
        note: f.v.note,
        terms_version: g.terms_version ?? null,
        consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share },
      })
      if (!r.ok) return setErr(r.error)
      onDone({ kind: "reg", no: r.data.registration.no, state: r.data.registration.state })
    } finally {
      setBusy(false)
    }
  }

  const ins = (account?.insurers ?? []).map((i) => ({ value: i.code, label: `${i.code} · ${i.short}` }))
  const chk = (key: "call" | "photo" | "alone" | "share" | "terms", label: ReactNode, invalid?: boolean) => (
    <label className={cx(ui.chk, invalid && ui.chkErr)} data-invalid={invalid || undefined}>
      <input type="checkbox" checked={f.v[key] as boolean} onChange={(e) => f.setV((p) => ({ ...p, [key]: e.target.checked }))} />
      <i />
      <span>{label}</span>
    </label>
  )

  if (step === 3)
    return (
      <Pane
        kicker="04"
        title="Kdo bude chodit?"
        note={guest ? "Účet nemusíš mít. Vyplň kontakt a trenér ti zavolá, potvrdí místo a pošle platbu." : "Vyber dítě z účtu, nebo přidej nové."}
      >
        <div className={k.form}>
          {guest && (
            <p className={k.acct}>
              Máš účet? <ChromeLink to="/account">Přihlas se</ChromeLink> — děti a platby pak najdeš na jednom místě.
            </p>
          )}
          {!guest && kids.length > 0 && (
            <div className={k.kids} role="radiogroup" aria-label="Dítě">
              {[...kids.map((x) => ({ id: x.id, name: `${x.first} ${x.last}`, sub: x.group || "z účtu" })), { id: "new", name: "+ Nové dítě", sub: "přidat do účtu" }].map((x) => (
                <button key={x.id} type="button" role="radio" aria-checked={child === x.id} className={k.kid} onClick={() => f.setV((p) => ({ ...p, child: x.id }))}>
                  <b>{x.name}</b>
                  <small>{x.sub}</small>
                </button>
              ))}
            </div>
          )}
          <FieldGrid>
            {guest && (
              <>
                <Field id="kParent" label="Rodič" autoComplete="name" value={f.v.parent} onChange={f.set("parent")} invalid={f.err.parent} shake={f.shake} error="Doplň jméno." />
                <Field id="kPhone" type="tel" label="Telefon" autoComplete="tel" value={f.v.phone} onChange={f.set("phone")} invalid={f.err.phone} shake={f.shake} error="Doplň telefon." />
                <Field id="kMail" type="email" wide label="E-mail" autoComplete="email" value={f.v.email} onChange={f.set("email")} invalid={f.err.email} shake={f.shake} error="Zkontroluj e-mail." />
              </>
            )}
            {(guest || child === "new") && (
              <>
                <Field id="kFirst" label="Jméno dítěte" value={f.v.first} onChange={f.set("first")} invalid={f.err.first} shake={f.shake} error="Doplň jméno." />
                <Field id="kLast" label="Příjmení" value={f.v.last} onChange={f.set("last")} invalid={f.err.last} shake={f.shake} error="Doplň příjmení." />
                <Field id="kBorn" type="date" label="Datum narození" value={f.v.born} onChange={f.set("born")} invalid={f.err.born} shake={f.shake} error="Vyplň datum narození." />
                {!guest && (
                  <Field id="kIns" label="Zdravotní pojišťovna" value={f.v.insurer} onChange={f.set("insurer") as never} invalid={f.err.insurer} shake={f.shake} error="Vyber pojišťovnu." options={[{ value: "", label: "Vyber…" }, ...ins]} />
                )}
              </>
            )}
          </FieldGrid>
          <input className={k.hp} tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.v.website} onChange={f.set("website")} name="website" />
          {guest && chk("call", "Nemám účet — zavolejte mi a přihlášku dokončíme po telefonu", f.err.call)}
        </div>
        <div className={k.inlineBar}>
          <span />
          <button type="button" className={k.next} onClick={() => checkChild() && onNext()}>
            Pokračovat →
          </button>
        </div>
      </Pane>
    )

  return (
    <Pane kicker="05" title="Shrnutí" note={asInquiry ? "Pošleme žádost trenérovi. Ozve se do dvou pracovních dnů a potvrdí místo i platbu." : "Po odeslání přihlášku potvrdíme a platbu najdeš v účtu."}>
      <div className={k.summary}>
        <dl>
          <div>
            <dt>Dítě</dt>
            <dd>{childName || "—"}</dd>
          </div>
          <div>
            <dt>Plán</dt>
            <dd>
              {plan === "year" ? "Celý rok" : "Pololetí"} · {periodLabel}
            </dd>
          </div>
          <div>
            <dt>Kdy</dt>
            <dd>{when}</dd>
          </div>
          <div>
            <dt>Kde</dt>
            <dd>{Array.from(new Set(chosen.map((c) => c.group.venue || c.group.place))).join(" · ")}</dd>
          </div>
          <div className={k.total}>
            <dt>Cena</dt>
            <dd>{kc(price) ?? "po domluvě"}</dd>
          </div>
        </dl>
        <div className={k.form}>
          {chk("photo", "Fotky z tréninků a akcí smíme zveřejnit")}
          {chk("alone", "Po tréninku může odejít samo")}
          {chk("share", "Kontakt smíme dát ostatním rodičům (spolujízdy)")}
          {chk(
            "terms",
            <>
              Souhlasím s <ChromeLink to="/smluvni-podminky">podmínkami</ChromeLink>
            </>,
            f.err.terms
          )}
          <FieldGrid>
            <Field id="kNote" wide multiline label="Poznámka pro trenéra" hint="nepovinné" value={f.v.note} onChange={f.set("note") as never} />
          </FieldGrid>
        </div>
      </div>
      {err && (
        <p className={ui.formErr} role="alert">
          {err}
        </p>
      )}
      <div className={k.inlineBar}>
        <button type="button" className={k.back} onClick={onBack}>
          ← Zpět
        </button>
        <button type="button" className={k.next} disabled={busy} onClick={() => void submit()}>
          {busy ? "Odesílám…" : asInquiry ? "Odeslat žádost →" : "Odeslat přihlášku →"}
        </button>
      </div>
    </Pane>
  )
}

/* ── hotovo + „Získáváte slevu 500,-" ──────────────────────────────── */

function Done({ done, plan, account, onClose }: { done: { kind: "reg" | "inq"; no: string; state?: string }; plan: Plan | null; account: boolean; onClose: () => void }) {
  const msg =
    done.kind === "inq"
      ? "Žádost máme. Trenér se ozve do dvou pracovních dnů, potvrdí místo a pošle platbu."
      : done.state === "waitlist"
        ? "Trénink je teď plný — jsi mezi náhradníky. Jakmile se uvolní místo, ozveme se."
        : done.state === "confirmed"
          ? "Přihláška je potvrzená. Platbu najdeš v účtu v Platbách — kartou, QR kódem nebo převodem."
          : "Přihlášku máme. Do pár dní ji potvrdíme a pošleme platební údaje e-mailem."
  return (
    <section className={k.done} role="status">
      <p className={k.doneNo}>{done.no ? `${done.kind === "inq" ? "Žádost" : "Přihláška"} ${done.no}` : "Odesláno"}</p>
      <h3>Hotovo, díky!</h3>
      <p>{msg}</p>
      <aside className={k.perk} aria-label="Sleva pro členy">
        <span className={k.tape} aria-hidden="true" />
        <b>Získáváte slevu 500,-</b>
        <span>Děti z kroužku mají slevu na letní tábory{plan === "year" ? " po celý rok" : ""}. Uplatní se sama při přihlášce na tábor.</span>
      </aside>
      <div className={k.inlineBar}>
        <button type="button" className={k.back} onClick={onClose}>
          Zavřít
        </button>
        <ChromeLink to={account ? (done.kind === "reg" ? "/account/platby" : "/account") : "/account"} className={k.next}>
          {account ? (done.kind === "reg" ? "Do účtu k platbě →" : "Do účtu →") : "Založit účet →"}
        </ChromeLink>
      </div>
    </section>
  )
}
