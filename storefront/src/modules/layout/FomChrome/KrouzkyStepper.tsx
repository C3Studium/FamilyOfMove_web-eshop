"use client"

/*
 * Kroužky — velké okno přes celou obrazovku s průvodcem přihlášky.
 *
 *   01 Úvod     text a fakta vlevo, fotka nebo video vpravo (místo 3D)
 *   02 Plán     pololetí / celý rok (u pololetí i které)
 *   03 Dny      1× nebo 2× týdně
 *   04 Čas      karty tréninků (St 16, St 17, Čt 16, Čt 17 …) ze živé nabídky;
 *               1 den = jedna karta, ostatní zamčené; 2 dny = jedna karta na den
 *   05 Dítě     z účtu, nebo nové; bez účtu rodič + dítě + „zavolejte mi"
 *   06 Souhrn   cena, souhlasy, odeslat
 *
 * S účtem a časy z jedné skupiny → přihláška (`POST /registrations`).
 * Bez účtu nebo s časy ze dvou skupin → poptávka „kroužek" (Studio → Poptávky),
 * trenér dítě zapíše po telefonu. Backend drží přihlášku vždy v jedné skupině.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { createChild, getActivityOffer, register, sendInquiry } from "@lib/data/activities"
import { FieldGrid, Field, ui } from "@modules/account/FomAccount/ui"

import type { Live } from "./activities"
import ChromeLink from "./ChromeLink"
import { loadLive } from "./liveOffer"
import {
  Bar,
  Card,
  Chk,
  DAY,
  DAY_LONG,
  Done,
  Empty,
  Intro,
  KidStep,
  Pane,
  Shell,
  checkKid,
  childOf,
  k,
  kc,
  kidName,
  loadAccount,
  useKidForm,
  type Account,
} from "./Stepper"

type Slot = { id: string; day: number; from: string; to: string; free: number | null }
type Price = { term: number | null; year: number | null }
type Group = { id: string; name: string; age?: string; place: string; venue?: string; coach?: string | null; slots: Slot[]; prices: Record<string, Price>; terms_version?: string | null }
type Period = { key: "h1" | "h2" | "year"; label: string; from: string; to: string }

/** Jeden trénink = slot + jeho skupina (karta v kroku Čas). */
type Pick = Slot & { group: Group }
type Plan = "term" | "year"
type Sent = { kind: "reg" | "inq"; no: string; state?: string }

const STEPS = ["Úvod", "Plán", "Dny", "Čas", "Dítě", "Souhrn"] as const
const [INTRO, PLAN, DAYS, TIME, KID, SUM] = [0, 1, 2, 3, 4, 5]

let cache: Promise<{ live: Live | null; groups: Group[]; periods: Period[]; season: string }> | null = null
async function loadAll(): Promise<NonNullable<Awaited<typeof cache>>> {
  const live = await loadLive()
  if (!live) throw new Error("offer")
  const groups = ((live as { krouzky?: { groups?: Group[] } }).krouzky?.groups ?? []) as Group[]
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
  return { live, groups, periods, season }
}

export default function KrouzkyStepper({ active, onClose }: { active: boolean; onClose: () => void }) {
  const body = useRef<HTMLDivElement>(null)

  const [data, setData] = useState<(Awaited<ReturnType<typeof loadAll>> & { account: Account }) | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!active) return
    // Účet se mohl mezitím změnit (přihlášení) — nabídka jednou, účet při každém otevření.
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

  const [step, setStep] = useState(INTRO)
  const [dir, setDir] = useState<1 | -1>(1)
  const [plan, setPlan] = useState<Plan | null>(null)
  const [period, setPeriod] = useState<string>("")
  const [days, setDays] = useState<1 | 2 | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [done, setDone] = useState<Sent | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState("")
  const f = useKidForm()

  /* Nové otevření = průvodce od úvodu (po odeslání i po zavření). */
  useEffect(() => {
    if (!active) return
    setStep(INTRO)
    setDone(null)
    setErr("")
  }, [active])

  const account = data?.account ?? null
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
  const guest = !account
  const asInquiry = guest || mixed
  const periodKey = plan === "year" ? "year" : period || termPeriods[0]?.key || "h1"
  const periodLabel = plan === "year" ? (yearPeriod?.label ?? "Celý rok") : (termPeriods.find((p) => p.key === period)?.label ?? "Pololetí")
  const when = chosen.map((c) => `${DAY_LONG[c.day]} ${c.from}–${c.to} (${c.group.name})`).join(" + ")
  const ready = !!data && groups.length > 0

  const go = useCallback(
    (to: number) => {
      setDir(to > step ? 1 : -1)
      setStep(to)
      body.current?.scrollTo({ top: 0 })
    },
    [step]
  )

  const canNext = [
    true,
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

  const submit = async () => {
    setErr("")
    if (!plan || !days || !f.check({ terms: !f.v.terms } as never)) return
    const child = childOf(f, account)
    const kid = account?.kids.find((x) => x.id === child)
    const name = kidName(f, account)
    setBusy(true)
    try {
      if (asInquiry) {
        const lines = [
          `Přihláška na kroužek — ${plan === "year" ? "celý rok" : "pololetí"} (${periodLabel}), ${days}× týdně.`,
          `Čas: ${when}.`,
          `Dítě: ${name}${f.v.born || kid?.born ? `, nar. ${f.v.born || kid?.born}` : ""}.`,
          price != null ? `Cena podle ceníku: ${kc(price)}.` : "",
          mixed ? "Časy jsou ze dvou skupin — potvrdit po telefonu." : "",
          guest ? "Rodič nemá účet — prosí o zavolání." : "",
          `Souhlasy: fotky ${f.v.photo ? "ano" : "ne"}, odchod sám ${f.v.alone ? "ano" : "ne"}, kontakt rodičům ${f.v.share ? "ano" : "ne"}, podmínky ano.`,
          f.v.note.trim() ? `Poznámka: ${f.v.note.trim()}` : "",
        ].filter(Boolean)
        const r = await sendInquiry({
          kind: "club",
          name: guest ? f.v.parent.trim() : account?.parent.name || name,
          email: guest ? f.v.email.trim() : (account?.parent.email ?? ""),
          phone: guest ? f.v.phone.trim() : account?.parent.phone || undefined,
          people: 1,
          wish_date: chosen.map((c) => `${DAY[c.day]} ${c.from}`).join(" + "),
          message: lines.join("\n"),
          website: f.v.website,
        })
        if (!r.ok) return setErr(r.error)
        setDone({ kind: "inq", no: r.data.inquiry?.no ?? "" })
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
        f.setV((p) => ({ ...p, child: childId }))
      }
      const g = chosen[0].group
      const r = await register({
        kind: "club",
        child_id: childId,
        group_id: g.id,
        slot_ids: chosen.map((c) => c.id),
        plan,
        period: periodKey,
        note: f.v.note,
        terms_version: g.terms_version ?? null,
        consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share },
      })
      if (!r.ok) return setErr(r.error)
      setDone({ kind: "reg", no: r.data.registration.no, state: r.data.registration.state })
    } finally {
      setBusy(false)
    }
  }

  const next = () => {
    if (step === KID) return checkKid(f, account) && go(SUM)
    if (step === SUM) return void submit()
    go(step + 1)
  }

  const kicker = (i: number) => String(i + 1).padStart(2, "0")

  return (
    <Shell
      id="fom-krouzky-title"
      active={active}
      onClose={onClose}
      kicker={`Přihláška · ${data?.season ? `školní rok ${data.season}` : "celý školní rok"}`}
      title="Kroužky"
      brush="pohyb každý týden"
      labels={done ? null : STEPS}
      step={step}
      onStep={go}
      bodyRef={body}
      bar={
        !done && (step === INTRO || ready) ? (
          <Bar
            back={step ? "Zpět" : "Zavřít"}
            onBack={() => (step ? go(step - 1) : onClose())}
            next={step === INTRO ? "Přihlásit se" : step === SUM ? (asInquiry ? "Odeslat žádost" : "Odeslat přihlášku") : "Pokračovat"}
            onNext={next}
            disabled={!canNext || (step === INTRO && !ready)}
            busy={busy}
          >
            {step === INTRO ? (
              !data && !failed ? "Načítám termíny…" : null
            ) : (
              <>
                {plan ? (plan === "year" ? "Celý rok" : "Pololetí") : "—"}
                {days ? ` · ${days}× týdně` : ""}
                {chosen.length ? ` · ${chosen.map((c) => `${DAY[c.day]} ${c.from}`).join(" + ")}` : ""}
                {price != null && <b>{kc(price)}</b>}
              </>
            )}
          </Bar>
        ) : null
      }
    >
      {done ? (
        <Done
          no={done.no ? `${done.kind === "inq" ? "Žádost" : "Přihláška"} ${done.no}` : "Odesláno"}
          msg={
            done.kind === "inq"
              ? "Žádost máme. Trenér se ozve do dvou pracovních dnů, potvrdí místo a pošle platbu."
              : done.state === "waitlist"
                ? "Trénink je teď plný — jsi mezi náhradníky. Jakmile se uvolní místo, ozveme se."
                : done.state === "confirmed"
                  ? "Přihláška je potvrzená. Platbu najdeš v účtu v Platbách — kartou, QR kódem nebo převodem."
                  : "Přihlášku máme. Do pár dní ji potvrdíme a pošleme platební údaje e-mailem."
          }
          actions={
            <>
              <button type="button" className={k.back} onClick={onClose}>
                Zavřít
              </button>
              <ChromeLink to={account ? (done.kind === "reg" ? "/account/platby" : "/account") : "/account"} className={k.next}>
                {account ? (done.kind === "reg" ? "Do účtu k platbě →" : "Do účtu →") : "Založit účet →"}
              </ChromeLink>
            </>
          }
        >
          <aside className={k.perk} aria-label="Sleva pro členy">
            <span className={k.tape} aria-hidden="true" />
            <b>Získáváte slevu 500,-</b>
            <span>Děti z kroužku mají slevu na letní tábory{plan === "year" ? " po celý rok" : ""}. Uplatní se sama při přihlášce na tábor.</span>
          </aside>
        </Done>
      ) : step === INTRO ? (
        <div key="intro" className={k.pane} data-dir={dir}>
          <Intro which="krouzky" live={data?.live ?? null} perkHref="/zkusebni-trenink" />
          {failed && (
            <p className={k.warn} role="status">
              Termíny se teď nepodařilo načíst. Zkus to prosím za chvíli, nebo nám <ChromeLink to="/podpora?aktivita=krouzky#napis-nam">napiš</ChromeLink>.
            </p>
          )}
          {data && !groups.length && (
            <p className={k.warn} role="status">
              Kroužky na tento rok teď nejsou otevřené. Chceš vědět, až otevřeme? <ChromeLink to="/podpora?aktivita=krouzky#napis-nam">Napiš nám</ChromeLink>.
            </p>
          )}
        </div>
      ) : !ready ? (
        <Empty>Načítám kroužky…</Empty>
      ) : (
        <div key={step} className={k.pane} data-dir={dir}>
          {step === PLAN && (
            <Pane kicker={kicker(PLAN)} title="Jak chceš platit?" note="Cena je za jedno dítě. Celý rok vyjde levněji.">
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

          {step === DAYS && (
            <Pane kicker={kicker(DAYS)} title="Kolikrát týdně?" note="Trénujeme ve středu a ve čtvrtek. Dny se dají později změnit v účtu nebo po telefonu.">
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

          {step === TIME && (
            <Pane
              kicker={kicker(TIME)}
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
                      {on && (
                        <span className={k.tick} aria-hidden="true">
                          ✓
                        </span>
                      )}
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

          {step === KID && (
            <Pane
              kicker={kicker(KID)}
              title="Kdo bude chodit?"
              note={guest ? "Účet nemusíš mít. Vyplň kontakt a trenér ti zavolá, potvrdí místo a pošle platbu." : "Vyber dítě z účtu, nebo přidej nové."}
            >
              <KidStep f={f} account={account} call="Nemám účet — zavolejte mi a přihlášku dokončíme po telefonu" />
            </Pane>
          )}

          {step === SUM && plan && days && (
            <Pane kicker={kicker(SUM)} title="Shrnutí" note={asInquiry ? "Pošleme žádost trenérovi. Ozve se do dvou pracovních dnů a potvrdí místo i platbu." : "Po odeslání přihlášku potvrdíme a platbu najdeš v účtu."}>
              <div className={k.summary}>
                <dl>
                  <div>
                    <dt>Dítě</dt>
                    <dd>{kidName(f, account) || "—"}</dd>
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
                  <Chk f={f} name="photo">
                    Fotky z tréninků a akcí smíme zveřejnit
                  </Chk>
                  <Chk f={f} name="alone">
                    Po tréninku může odejít samo
                  </Chk>
                  <Chk f={f} name="share">
                    Kontakt smíme dát ostatním rodičům (spolujízdy)
                  </Chk>
                  <Chk f={f} name="terms">
                    Souhlasím s <ChromeLink to="/smluvni-podminky">podmínkami</ChromeLink>
                  </Chk>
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
            </Pane>
          )}
        </div>
      )}
    </Shell>
  )
}
