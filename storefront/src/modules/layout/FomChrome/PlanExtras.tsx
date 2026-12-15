"use client"

import { useState } from "react"
import ChromeLink from "./ChromeLink"
import p from "./trainingPlan.module.scss"

/**
 * Vysvětlivky u výběru plánu kroužku: kolik rodič doopravdy zaplatí po
 * příspěvku pojišťovny a proč s námi (jen tvrzení, která web jinde dokládá:
 * zkušební trénink zdarma, náhrady, padání jako první krok, od roku 2012).
 *
 * Částky: příspěvek na kroužek 2026 z `backend/assets/pojistovny-2026.json`
 * (stejná data hlídá Workbot v Aktivity → Dokumenty). Při změně upravit i tady.
 */
const INSURERS = [
  { code: "111", short: "VZP", amount: 2000, age: "0–18 let" },
  { code: "201", short: "VoZP", amount: 1000, age: "do 18 let" },
  { code: "205", short: "ČPZP", amount: 700, age: "3–17 let" },
  { code: "207", short: "OZP", amount: 1000, age: "6–14 let" },
  { code: "209", short: "ZPŠ", amount: 800, age: "do 18 let" },
  { code: "211", short: "ZPMV", amount: 1000, age: "2–18 let" },
  { code: "213", short: "RBP", amount: 500, age: "od 3 let" },
] as const

const fmt = (n: number) => `${n.toLocaleString("cs-CZ")} Kč`

export function InsurerCalc({ price, label }: { price: number | null; label: string }) {
  const [code, setCode] = useState<string>("111")
  const ins = INSURERS.find((x) => x.code === code) ?? INSURERS[0]
  const back = price != null ? Math.min(price, ins.amount) : ins.amount
  const net = price != null ? price - back : null
  const share = price ? Math.round((back / price) * 100) : 0
  return (
    <section className={p.calc} aria-labelledby="kolik-zaplatis">
      <div className={p.calcRow}>
        <div>
          <p id="kolik-zaplatis" className={p.calcKick}>
            Pojišťovna vrací část ceny — vyber svou
          </p>
          <div className={p.insurers} role="radiogroup" aria-label="Zdravotní pojišťovna dítěte">
            {INSURERS.map((x) => (
              <button key={x.code} type="button" role="radio" aria-checked={x.code === code} onClick={() => setCode(x.code)}>
                {x.short}
              </button>
            ))}
          </div>
        </div>
        {price != null && net != null ? (
          <p className={p.calcNet}>
            <small>
              {label}: <s>{fmt(price)}</s> − {ins.short} až {fmt(back)}
            </small>
            <strong>{net === 0 ? "0 Kč" : `od ${fmt(net)}`}</strong>
            <small>po příspěvku</small>
          </p>
        ) : null}
      </div>
      <p className={p.calcNote}>
        {price != null && net != null
          ? `${net === 0 ? `${ins.short} pokryje celou cenu.` : `${ins.short} pokryje až ${share} % ceny.`} Pro děti ${ins.age}, jednou za kalendářní rok. Potvrzení o zaplacení stáhneš v účtu po platbě.`
          : `${ins.short} přispívá na kroužek až ${fmt(ins.amount)} ročně (děti ${ins.age}). Potvrzení o zaplacení stáhneš v účtu.`}
      </p>
    </section>
  )
}

const REASONS = [
  { big: "0 Kč", t: "První trénink na zkoušku", d: "Přijď si to vyzkoušet, než zaplatíš.", href: "/zkusebni-trenink" },
  { big: "1.", t: "Nejdřív se učíme padat", d: "Skoky stavíme postupně, na měkkých plochách, vždy s trenérem." },
  { big: "↺", t: "Zameškaný trénink nahradíš", d: "Nemoc nebo škola v přírodě? Náhradu si zarezervuješ v účtu." },
  { big: "2012", t: "Trénujeme od roku 2012", d: "Parkourová komunita, kroužky, tábory i akce." },
] as const

export function Reasons() {
  return (
    <ul className={p.reasons} aria-label="Proč kroužek u nás">
      {REASONS.map((r) => (
        <li key={r.t}>
          <span className={p.big} aria-hidden="true">
            {r.big}
          </span>
          <b>{r.t}</b>
          <small>
            {r.d}
            {"href" in r ? (
              <>
                {" "}
                <ChromeLink to={r.href}>Jak na to →</ChromeLink>
              </>
            ) : null}
          </small>
        </li>
      ))}
    </ul>
  )
}
