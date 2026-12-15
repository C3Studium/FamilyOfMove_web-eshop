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
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react"

import { createChild, getActivityOffer, register, sendInquiry } from "@lib/data/activities"
import { FieldGrid, Field, ui } from "@modules/account/FomAccount/ui"

import type { Live } from "./activities"
import ChromeLink from "./ChromeLink"
import { InsurerCalc, Reasons } from "./PlanExtras"
import TrainingPlan from "./TrainingPlan"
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
  clearDraft,
  readDraft,
  saveDraft,
  k,
  kc,
  kidName,
  loadAccount,
  useKidForm,
  type Account,
  type AuthHooks,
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
  /** Skupina podle rodiče (začátečníci / pokročilí) — jen doporučení časů. */
  const [level, setLevel] = useState<string>("")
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
    // Návrat po registraci (ověřovací e-mail) nebo rozepsaná přihláška → stejný krok.
    const d = readDraft("krouzky")
    if (d) {
      const x = d.extra as { plan?: Plan | null; period?: string; days?: 1 | 2 | null; level?: string; picked?: string[] }
      setPlan(x.plan ?? null)
      setPeriod(x.period ?? "")
      setDays(x.days ?? null)
      setLevel(x.level ?? "")
      setPicked(x.picked ?? [])
      f.setV((p) => ({ ...p, ...d.form }))
      setStep(d.step)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  useEffect(() => {
    if (done) clearDraft()
  }, [done])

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
  /* Skupiny od nejdřívějšího času: dřív začátečníci, později pokročilí. */
  const levels = useMemo(
    () => [...groups].sort((a, b) => (a.slots.map((x) => x.from).sort()[0] ?? "").localeCompare(b.slots.map((x) => x.from).sort()[0] ?? "")),
    [groups]
  )
  const levelGroup = levels.find((g) => g.id === level) ?? null
  const levelIndex = (id: string) => levels.findIndex((g) => g.id === id)
  /* Časy: doporučená skupina napřed, ostatní za ní (vybrat jdou taky). */
  const shown = levelGroup ? [...picks].sort((a, b) => Number(b.group.id === level) - Number(a.group.id === level) || a.day - b.day || a.from.localeCompare(b.from)) : picks
  const chosen = picks.filter((p) => picked.includes(p.id))
  const offLevel = levelGroup ? chosen.filter((c) => c.group.id !== level) : []
  /** „St a Čt 16:00–17:00" — kdy skupina trénuje. */
  const groupWhen = (g: Group) => {
    const ds = Array.from(new Set(g.slots.map((x) => x.day))).sort((a, b) => a - b)
    const ts = Array.from(new Set(g.slots.map((x) => `${x.from}–${x.to}`)))
    return `${ds.map((d) => DAY[d]).join(" a ")} ${ts.join(", ")}`
  }
  const levelHint = (g: Group) => (levelIndex(g.id) === 0 ? "Parkour zatím nezkoušel(a) nebo chodí první rok." : "Už má základy — pády, skoky a přeskoky.")
  /* Rodič vybral jinou skupinu, než do které dítě zařadil — vysvětlit, co to znamená. */
  const offUp = offLevel.find((c) => levelIndex(c.group.id) > levelIndex(level))
  const offDown = offLevel.find((c) => levelIndex(c.group.id) < levelIndex(level))
  const levelLine = levelGroup ? `Skupina podle rodiče: ${levelGroup.name}${offLevel.length ? ` (vybraný čas patří skupině ${offLevel.map((c) => c.group.name).join(" + ")})` : ""}.` : ""
  const mixed = new Set(chosen.map((p) => p.group.id)).size > 1
  const termPeriods = (data?.periods ?? []).filter((p) => p.key !== "year")
  const yearPeriod = (data?.periods ?? []).find((p) => p.key === "year")
  const price = plan && days ? (prices[String(days)]?.[plan] ?? null) : null
  const guest = !account
  const asInquiry = guest || mixed
  const periodKey = plan === "year" ? "year" : period || termPeriods[0]?.key || "h1"
  /* Kolik tréninků plán zhruba obsahuje (1× týdně, bez prázdnin) — pro kartu plánu. */
  const sessionsIn = (p?: Period) => {
    if (!p?.from || !p?.to) return null
    const weeks = Math.floor((+new Date(`${p.to}T12:00`) - +new Date(`${p.from}T12:00`)) / (7 * 864e5))
    return weeks > 4 ? weeks - (p.key === "year" ? 5 : 2) : null
  }
  const yearSave = prices["1"]?.term != null && prices["1"]?.year != null ? 2 * prices["1"].term - prices["1"].year : 0
  const toMin = (t: string) => {
    const [h, m] = t.split(":").map(Number)
    return h * 60 + (m || 0)
  }
  const slot0 = groups[0]?.slots[0]
  const slotMinutes = slot0 ? toMin(slot0.to) - toMin(slot0.from) : null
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
    !!days && (levels.length < 2 || !!level),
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
          levelLine,
          `Dítě: ${name}${f.v.born || kid?.born ? `, nar. ${f.v.born || kid?.born}` : ""}.`,
          price != null ? `Cena podle ceníku: ${kc(price)}.` : "",
          mixed ? "Časy jsou ze dvou skupin — potvrdit po telefonu." : "",
          guest ? "Rodič nemá účet — poslat vyplněnou přihlášku v PDF, změny jen zprávou nebo po telefonu." : "",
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
          application: guest
            ? {
                child: { name, born: f.v.born, insurer: f.v.insurer },
                parent: { name: f.v.parent.trim(), email: f.v.email.trim(), phone: f.v.phone.trim() },
                club: {
                  title: "Kroužek parkouru",
                  group: Array.from(new Set(chosen.map((c) => c.group.name))).join(" + "),
                  slots: chosen.map((c) => `${DAY_LONG[c.day]} ${c.from}–${c.to}`).join(" + "),
                  venue: Array.from(new Set(chosen.map((c) => c.group.venue || c.group.place))).join(", "),
                  period: periodLabel,
                  season: data?.season ?? "",
                  choice: chosen.length > 1 ? "both" : chosen[0]?.day === 2 ? "wed" : chosen[0]?.day === 3 ? "thu" : null,
                },
                consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share, terms: true },
                note: f.v.note.trim(),
              }
            : undefined,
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
        note: [levelLine && offLevel.length ? levelLine : "", f.v.note].filter(Boolean).join("\n"),
        terms_version: g.terms_version ?? null,
        consents: { photo: f.v.photo, alone: f.v.alone, share: f.v.share },
      })
      if (!r.ok) return setErr(r.error)
      setDone({ kind: "reg", no: r.data.registration.no, state: r.data.registration.state })
    } finally {
      setBusy(false)
    }
  }

  const auth: AuthHooks = {
    save: () => saveDraft("krouzky", KID, { plan, period, days, level, picked }, f),
    onAuthed: async () => {
      const acc = await loadAccount()
      if (!acc) return false
      setData((d) => d && { ...d, account: acc })
      if (f.v.first.trim()) f.setV((p) => ({ ...p, child: "new" }))
      return true
    },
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
          <Intro
            which="krouzky"
            live={data?.live ?? null}
            perkHref="/zkusebni-trenink"
            cta={{ label: ready ? "Přihlásit se" : failed || data ? "Zatím bez termínů" : "Načítám termíny…", onClick: () => go(PLAN), disabled: !ready }}
          />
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
            <Pane kicker={kicker(PLAN)} title="Jak chceš platit?" note={yearSave > 0 ? `Vyber jednu z možností. Cena je za jedno dítě, celý rok vyjde o ${kc(yearSave)} levněji než dvě pololetí.` : "Vyber jednu z možností. Cena je za jedno dítě."}>
              <div className={k.planGrid}>
              <div>
              <div className={k.cards} data-count="2">
                {(["term", "year"] as Plan[]).map((p, i) => {
                  const lo = prices["1"]?.[p]
                  const hi = prices["2"]?.[p]
                  const n = sessionsIn(p === "year" ? yearPeriod : (termPeriods.find((x) => x.key === period) ?? termPeriods[0]))
                  const termLo = prices["1"]?.term
                  const save = p === "year" && lo != null && termLo != null ? 2 * termLo - lo : 0
                  const points = [
                    n ? `cca ${n} tréninků při 1× týdně` : null,
                    n && lo != null ? `${kc(Math.round(lo / n))} za jeden trénink` : null,
                    p === "year" ? (save > 0 ? `ušetříš ${kc(save)} proti dvěma pololetím` : "místo ve skupině na celý rok") : "platíš dvakrát za rok",
                    "zameškaný trénink si nahradíš",
                  ].filter(Boolean) as string[]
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
                      meta={
                        <span className={k.cardPoints}>
                          {points.map((x) => (
                            <span key={x}>{x}</span>
                          ))}
                        </span>
                      }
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
              <InsurerCalc
                price={prices["1"]?.[plan ?? "year"] ?? null}
                label={plan === "term" ? "Pololetí 1× týdně" : "Celý rok 1× týdně"}
              />
              </div>
              <TrainingPlan minutes={slotMinutes} coach={groups[0]?.coach} place={groups[0]?.venue || groups[0]?.place} />
              </div>
              <Reasons />
            </Pane>
          )}

          {step === DAYS && (
            <Pane
              kicker={kicker(DAYS)}
              title={levels.length > 1 ? "Do jaké skupiny patří?" : "Kolikrát týdně?"}
              note={levels.length > 1 ? "Podle toho ti v dalším kroku nabídneme časy. Nevíš? Vyber začátečníky — trenér to na prvním tréninku ověří." : "Trénujeme ve středu a ve čtvrtek. Počet dní jde později změnit."}
            >
              {levels.length > 1 && (
                <div className={k.levels} role="radiogroup" aria-label="Skupina">
                  {levels.map((g) => (
                    <button key={g.id} type="button" role="radio" aria-checked={level === g.id} className={k.level} onClick={() => setLevel(g.id)}>
                      <span className={k.levelName}>{g.name}</span>
                      <span className={k.levelHint}>{levelHint(g)}</span>
                      <span className={k.levelWhen}>
                        {groupWhen(g)}
                        {g.age ? ` · ${g.age}` : ""}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {levels.length > 1 && <h3 className={k.subhead}>Kolikrát týdně?</h3>}
              <div className={k.cards} data-count="2">
                {([1, 2] as const).map((n, i) => (
                  <Card
                    key={n}
                    tone={i ? "black" : "cream"}
                    tilt={i ? 1 : -1.4}
                    on={days === n}
                    onClick={() => chooseDays(n)}
                    big={n === 1 ? "1× týdně" : "2× týdně"}
                    sub={(n === 1 ? "středa nebo čtvrtek" : "středa i čtvrtek") + (levelGroup ? ` · ${Array.from(new Set(levelGroup.slots.map((x) => x.from))).join(", ")}` : "")}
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
                  ? "Vyber jeden trénink ve středu a jeden ve čtvrtek. Den i čas jde později změnit."
                  : "Vyber jeden trénink. Den i čas jde později změnit."
              }
            >
              {levelGroup && <h3 className={k.subhead}>Časy skupiny {levelGroup.name}</h3>}
              <div className={k.slots}>
                {shown.map((p, i) => {
                  const other = !!levelGroup && p.group.id !== level
                  const first = other && !shown.slice(0, i).some((x) => x.group.id !== level)
                  const on = picked.includes(p.id)
                  const off = locked(p)
                  return (
                    <Fragment key={p.id}>
                    {first && (
                      <h3 className={k.subhead} data-wide>
                        Další časy · jiná skupina
                      </h3>
                    )}
                    <button
                      type="button"
                      className={k.slot}
                      aria-pressed={on}
                      aria-disabled={off || undefined}
                      data-on={on || undefined}
                      data-off={off || undefined}
                      data-full={p.free === 0 || undefined}
                      data-other={other || undefined}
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
                    </Fragment>
                  )
                })}
              </div>
              {offUp && levelGroup && (
                <p className={k.warn} role="status">
                  <b>Vybral(a) jsi čas skupiny {offUp.group.name}</b> ({DAY_LONG[offUp.day]} {offUp.from}–{offUp.to}). Ta je pro děti, které už základy mají — dítě jsi zařadil(a) do skupiny {levelGroup.name}. Přihlásit se tam můžete; trenér na prvním tréninku ověří, jestli mu tempo sedí, a kdyby ne, nabídne čas skupiny {levelGroup.name}.
                </p>
              )}
              {offDown && levelGroup && (
                <p className={k.warn} role="status">
                  <b>Vybral(a) jsi čas skupiny {offDown.group.name}</b> ({DAY_LONG[offDown.day]} {offDown.from}–{offDown.to}). Tam se začíná od základů, takže dítě, které už je umí, se bude chvíli opakovat. Pokud vám jiný čas nesedí, nevadí — trenér mu přidá těžší varianty.
                </p>
              )}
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
              note={guest ? "Účet mít nemusíš — přihláška platí stejně a pošleme ti ji vyplněnou v PDF. Bez účtu ale změny (den, čas) řešíme jen zprávou nebo po telefonu." : "Vyber dítě z účtu, nebo přidej nové."}
            >
              <KidStep f={f} account={account} call="Nemám účet — přihlášku mi pošlete vyplněnou, změny vyřešíme zprávou nebo po telefonu" auth={auth} />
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
