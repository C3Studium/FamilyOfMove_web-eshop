"use client"

import Image from "next/image"
import { useEffect, useRef, useState, type KeyboardEvent } from "react"

import { getActivitiesOffer } from "@lib/data/activities"

import {
  ACTIVITY,
  ACTIVITY_KEYS,
  WEEKDAYS,
  groupWhen,
  monthGrid,
  signUpHref,
  termOn,
  termRange,
  type ActivityKey,
  type Group,
  type Plan,
  type Term,
} from "./activities"
import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { useFocusTrap, usePresence } from "./hooks"

import a from "./activity.module.scss"

type View = "list" | "cal"

/** Živá nabídka z backendu (kroužky + tábory); načte se jednou za návštěvu. */
type Live = {
  krouzky?: { groups: Group[] }
  tabory?: { terms: (Term & { state?: string; price_amount?: number; deposit?: number | null })[]; months: [number, number, string][] }
  treninky?: { groups: Group[] }
  komunita?: { terms: Term[]; months: [number, number, string][] }
}
let liveOffer: Promise<Live | null> | null = null
function useLiveOffer(enabled: boolean) {
  const [live, setLive] = useState<Live | null>(null)
  useEffect(() => {
    if (!enabled) return
    liveOffer ??= getActivitiesOffer()
      .then((r) => (r.ok ? (r.data as Live) : null))
      .catch(() => null)
    let on = true
    void liveOffer.then((v) => on && setLive(v))
    return () => {
      on = false
    }
  }, [enabled])
  return live
}

const uniq = (xs: string[]) => xs.filter((x, i) => x && xs.indexOf(x) === i)

/** Fakta a výhoda okna podle živé nabídky (místo ukázkových textů). */
function liveFacts(key: ActivityKey, live: Live | null): { facts?: [string, string][]; perk?: string } {
  if (key === "krouzky" && live?.krouzky?.groups.length) {
    const g = live.krouzky.groups
    const ages = uniq(g.map((x) => x.age))
    return {
      facts: [
        ["Věk", ages.length ? ages.join(" · ") : "děti a mládež"],
        ["Kdy", uniq(g.flatMap((x) => (x.days as number[]).map((d) => WEEKDAYS[d]))).join(" · ")],
        ["Kde", uniq(g.map((x) => x.place.split(" · ")[0])).join(" · ")],
        ["Cena", g[0].price],
      ],
    }
  }
  if (key === "tabory" && live?.tabory?.terms.length) {
    const t = live.tabory.terms
    const min = Math.min(...t.map((x) => x.price_amount ?? Infinity))
    const dep = t.find((x) => x.deposit)?.deposit
    return {
      facts: [
        ["Věk", uniq(t.map((x) => x.age)).join(" · ") || "děti"],
        ["Kdy", live.tabory.months.map((m) => m[2]).join(" · ")],
        ["Kde", uniq(t.map((x) => x.place)).join(" · ")],
        ["Cena", Number.isFinite(min) ? `od ${min.toLocaleString("cs-CZ")} Kč` : t[0].price],
      ],
      perk: t.some((x) => x.state === "prereg")
        ? "Předregistrace — zatím nic neplatíte"
        : dep
          ? `Záloha ${dep.toLocaleString("cs-CZ")} Kč drží místo`
          : "Platí se až po potvrzení přihlášky",
    }
  }
  return {}
}

const spots = (free: number | null, open = "volný vstup") =>
  free === null
    ? open
    : free === 0
      ? "plno · náhradník"
      : free === 1
        ? "1 volné místo"
        : free < 5
          ? `${free} volná místa`
          : `${free} volných míst`

/**
 * Okno aktivity: fotka vlevo, popis, fakta a velké „Přihlásit se" vpravo,
 * pod tím rozvrh — seznam, nebo kalendář (týdenní skupiny: týden Po–Ne;
 * termíny: měsíce), u akcí na poptávku jen nabídka. Dole přepínač na ostatní
 * aktivity (`data-activity` — obslouží ho ChromeProvider).
 *
 * `onBack` (z rychlého vstupu) přidá „← Aktivity" a Escape vrací tam;
 * bez něj Escape okno zavře.
 */
export default function ActivityDialog({
  which,
  onBack,
  onClose,
  id,
}: {
  which: ActivityKey | null
  onBack?: () => void
  onClose: () => void
  id?: string
}) {
  const { href } = useChrome()
  const active = which !== null
  const { mounted, on } = usePresence(active, 700)
  /* Při zavírání dojede poslední obsah, ne prázdné okno. */
  const [shown, setShown] = useState<ActivityKey>("krouzky")
  if (which && which !== shown) setShown(which)
  const [view, setView] = useState<View>("list")
  const ref = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, active)

  useEffect(() => {
    if (!which) return
    setView("list")
    scroller.current?.scrollTo({ top: 0 })
    const timer = window.setTimeout(
      () => ref.current?.querySelector<HTMLElement>("[data-first]")?.focus({ preventScroll: true }),
      60
    )
    return () => window.clearTimeout(timer)
  }, [which])

  const live = useLiveOffer(mounted)

  if (!mounted) return null

  const info = ACTIVITY[shown]
  // Kroužky a tábory živě z backendu (přihláška → /prihlaska/<id>); ostatní zůstávají jako dřív.
  const livePlan: Plan | null =
    shown === "krouzky" && live?.krouzky
      ? { kind: "weekly", title: info.plan.title, groups: live.krouzky.groups }
      : shown === "tabory" && live?.tabory
        ? { kind: "dated", title: info.plan.title, terms: live.tabory.terms, months: live.tabory.months }
        : shown === "treninky" && live?.treninky
          ? { kind: "weekly", title: info.plan.title, groups: live.treninky.groups }
          : shown === "komunita" && live?.komunita
            ? { kind: "dated", title: info.plan.title, terms: live.komunita.terms, months: live.komunita.months }
            : null
  const plan = livePlan ?? info.plan
  /* Akce: vypsané workshopy a vystoupení ze živých akcí (Studio → Akce). */
  const workshops =
    shown === "akce"
      ? (live?.komunita?.terms ?? []).filter((t) => /workshop|vystoupen/i.test(`${t.name} ${t.kind}`) || t.kind === "akce")
      : []
  const lf = liveFacts(shown, live)
  const facts = lf.facts ?? info.facts
  const perk = lf.perk ?? info.perk
  const cta = !livePlan ? signUpHref(shown) : shown === "treninky" ? "/zkusebni-trenink" : shown === "komunita" ? "/account/orders" : "/prihlaska"
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return
    event.preventDefault()
    ;(onBack ?? onClose)()
  }

  return (
    <div
      ref={ref}
      id={id}
      className={a.sheet}
      data-on={on || undefined}
      role="dialog"
      aria-modal="true"
      aria-labelledby="fom-activity-title"
      onKeyDown={onKey}
    >
      <div ref={scroller} className={a.scroll} data-lenis-prevent>
        <div className={a.bar}>
          {onBack ? (
            <button type="button" className={a.back} onClick={onBack} data-first>
              <span aria-hidden="true">←</span> Aktivity
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            className={a.x}
            aria-label="Zavřít"
            onClick={onClose}
            data-first={onBack ? undefined : ""}
          >
            ✕
          </button>
        </div>

        <div className={a.top}>
          <figure className={a.pic}>
            <Image
              key={info.img}
              src={info.img}
              alt={info.alt}
              fill
              sizes="(min-width: 900px) 560px, 100vw"
              style={{ objectPosition: info.op }}
            />
            <span className={a.no} aria-hidden="true">
              {info.no}
            </span>
          </figure>

          <div className={a.body}>
            <p className={a.kicker}>{info.kicker}</p>
            <h2 id="fom-activity-title" className={a.title}>
              {info.title}
            </h2>
            <p className={a.lead}>{info.lead}</p>
            <p className={a.desc}>{info.desc}</p>
            <dl className={a.facts}>
              {facts.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <ChromeLink to={cta} className={a.cta}>
              <span>{info.cta}</span>
              <span aria-hidden="true">→</span>
            </ChromeLink>
            {shown === "krouzky" && livePlan ? (
              <ChromeLink to="/zkusebni-trenink" className={a.perk}>
                {perk} →
              </ChromeLink>
            ) : (
              <p className={a.perk}>{perk}</p>
            )}
          </div>
        </div>

        {shown === "akce" && workshops.length > 0 && (
          <section className={a.sched} aria-labelledby="fom-activity-now">
            <div className={a.schedHead}>
              <h3 id="fom-activity-now">Nynější workshopy</h3>
            </div>
            <ul className={a.list}>
              {workshops.map((t) => (
                <li key={t.id} className={a.row}>
                  <span className={a.rowName}>
                    <b>{t.name}</b>
                    <small>{t.kind}</small>
                  </span>
                  <span className={a.rowWhen}>{termRange(t)}</span>
                  <span className={a.rowPlace}>
                    {t.place}
                    {t.age ? ` · ${t.age}` : ""}
                  </span>
                  <span className={a.rowPrice}>{t.price}</span>
                  <Free free={t.free} />
                  <ChromeLink to={`/poptavka?co=${encodeURIComponent(`${t.name} · ${termRange(t)}`)}`} className={a.rowGo} aria-label={`Mám zájem: ${t.name}`}>
                    Mám zájem <span aria-hidden="true">→</span>
                  </ChromeLink>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className={a.sched} aria-labelledby="fom-activity-sched">
          <div className={a.schedHead}>
            <h3 id="fom-activity-sched">{plan.title}</h3>
            {plan.kind !== "offer" && (
              <div className={a.tabs} role="tablist" aria-label="Zobrazení">
                {(["list", "cal"] as View[]).map((v) => (
                  <button
                    key={v}
                    type="button"
                    role="tab"
                    aria-selected={view === v}
                    className={a.tab}
                    onClick={() => setView(v)}
                  >
                    {v === "list" ? "Seznam" : "Kalendář"}
                  </button>
                ))}
              </div>
            )}
          </div>

          <Schedule activity={shown} plan={plan} view={view} live={!!livePlan} />
        </section>

        <nav className={a.others} aria-label="Další aktivity">
          <span className={a.othersLabel}>Další aktivity</span>
          <ul>
            {ACTIVITY_KEYS.filter((key) => key !== shown).map((key) => (
              <li key={key}>
                <a href={href(signUpHref(key))} data-activity={key} aria-haspopup="dialog">
                  <i aria-hidden="true">{ACTIVITY[key].no}</i>
                  {ACTIVITY[key].title}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </div>
  )
}

function Schedule({ activity, plan, view, live }: { activity: ActivityKey; plan: Plan; view: View; live?: boolean }) {
  if (plan.kind === "offer") {
    return (
      <>
      <ul className={a.list}>
        {plan.offers.map((offer) => (
          <li key={offer.id} className={a.row}>
            <span className={a.rowName}>
              <b>{offer.name}</b>
            </span>
            <span className={a.rowWhen}>{offer.length}</span>
            <span className={a.rowPlace}>{offer.who}</span>
            <span className={a.rowPrice}>{offer.price}</span>
            <span className={a.rowFree} />
            <ChromeLink to={`/poptavka?co=${encodeURIComponent(offer.name)}`} className={a.rowGo} aria-label={`Poptat: ${offer.name}`}>
              Poptat <span aria-hidden="true">→</span>
            </ChromeLink>
          </li>
        ))}
      </ul>
      <ChromeLink to="/poptavka?typ=other" className={a.special}>
        <b>Něco speciálního?</b>
        <span>Vystoupení na festival, workshop na míru, sportovní den… Napiš, co potřebuješ, kdy a kde — ozveme se do dvou pracovních dnů.</span>
        <i aria-hidden="true">Napsat poptávku →</i>
      </ChromeLink>
      </>
    )
  }

  if (plan.kind === "weekly") {
    const go = (g: Group) =>
      !live ? signUpHref(activity, `${g.name} · ${groupWhen(g)}`) : activity === "treninky" ? `/zkusebni-trenink?skupina=${g.id}` : `/prihlaska/${g.id}`
    if (view === "list") {
      return (
        <ul className={a.list}>
          {plan.groups.map((group) => (
            <li key={group.id} className={a.row}>
              <span className={a.rowName}>
                <b>{group.name}</b>
                <small>{group.age}</small>
              </span>
              <span className={a.rowWhen}>{groupWhen(group)}</span>
              <span className={a.rowPlace}>{group.place}</span>
              <span className={a.rowPrice}>{group.price}</span>
              <Free free={group.free} open={live ? "volná místa" : undefined} />
              <Go to={go(group)} free={group.free} what={`${group.name}, ${groupWhen(group)}`} />
            </li>
          ))}
        </ul>
      )
    }
    return (
      <div className={a.week}>
        {WEEKDAYS.map((day, index) => {
          const sessions = plan.groups
            .filter((g) => (g.days as number[]).includes(index))
            .sort((x, y) => x.time.localeCompare(y.time))
          return (
            <div key={day} className={a.day} data-empty={!sessions.length || undefined}>
              <b className={a.dayName}>{day}</b>
              <div className={a.daySlots}>
                {sessions.map((g) => (
                  <ChromeLink key={g.id} to={go(g)} className={a.slot} data-full={g.free === 0 || undefined}>
                    <time>{g.time}</time>
                    <b>{g.name}</b>
                    <small>
                      {g.age} · {g.place.split(" · ")[0]}
                    </small>
                  </ChromeLink>
                ))}
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  const go = (t: Term) =>
    !live ? signUpHref(activity, `${t.name} · ${termRange(t)} · ${t.place}`) : activity === "komunita" ? "/account/orders" : `/prihlaska/${t.id}`
  if (view === "list") {
    return (
      <ul className={a.list}>
        {plan.terms.map((term) => (
          <li key={term.id} className={a.row}>
            <span className={a.rowName}>
              <b>{term.name}</b>
              <small>{term.kind}</small>
            </span>
            <span className={a.rowWhen}>{termRange(term)}</span>
            <span className={a.rowPlace}>
              {term.place} · {term.age}
            </span>
            <span className={a.rowPrice}>{term.price}</span>
            <Free free={term.free} />
            <Go to={go(term)} free={term.free} what={`${term.name}, ${termRange(term)}`} />
          </li>
        ))}
      </ul>
    )
  }
  return (
    <div className={a.months}>
      {plan.months.map(([year, month, label]) => (
        <div key={label} className={a.month}>
          <b className={a.monthName}>{label}</b>
          <div className={a.grid} role="presentation">
            {WEEKDAYS.map((d) => (
              <span key={d} className={a.wd}>
                {d}
              </span>
            ))}
            {monthGrid(year, month).map((iso, i) => {
              if (!iso) return <span key={`e${i}`} />
              const term = termOn(plan.terms, iso)
              const start = term?.from === iso
              return (
                <span
                  key={iso}
                  className={a.cell}
                  data-term={term ? term.id : undefined}
                  data-full={term?.free === 0 || undefined}
                  data-start={start || undefined}
                  data-end={term?.to === iso || undefined}
                >
                  {Number(iso.slice(8))}
                  {start && term ? (
                    <ChromeLink
                      to={go(term)}
                      className={a.cellTag}
                      aria-label={`${term.name}, ${termRange(term)}, ${term.place}`}
                    >
                      {term.short}
                    </ChromeLink>
                  ) : null}
                </span>
              )
            })}
          </div>
        </div>
      ))}
      <ul className={a.legend}>
        {plan.terms.map((term) => (
          <li key={term.id} data-full={term.free === 0 || undefined}>
            <b>{term.short}</b> {term.name} · {termRange(term)} · {term.place} · {spots(term.free)}
          </li>
        ))}
      </ul>
    </div>
  )
}

function Free({ free, open }: { free: number | null; open?: string }) {
  return (
    <span className={a.rowFree} data-full={free === 0 || undefined} data-open={free === null || undefined}>
      {spots(free, open)}
    </span>
  )
}

function Go({ to, free, what }: { to: string; free: number | null; what: string }) {
  const label = free === 0 ? "Náhradník" : "Přihlásit"
  return (
    <ChromeLink to={to} className={a.rowGo} aria-label={`${label}: ${what}`}>
      {label} <span aria-hidden="true">→</span>
    </ChromeLink>
  )
}
