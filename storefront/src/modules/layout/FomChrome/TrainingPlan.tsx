"use client"

import { useState } from "react"
import p from "./trainingPlan.module.scss"

/**
 * „Jak vypadá trénink" — schéma jednoho tréninku kroužku vedle výběru plánu.
 * Části a jejich poměr jsou v `PARTS` (vychází z popisu kroužku: pády a dopady,
 * pak skoky, přeskoky a lezení); délky se přepočtou na skutečnou délku tréninku.
 */
const PARTS = [
  { t: "Rozcvička a hra", d: "rozběhání, mobilita, hra na honěnou", w: 10 },
  { t: "Pády a dopady", d: "kotoul, dopad do dřepu, bezpečný pád", w: 15 },
  { t: "Technika", d: "skoky, přeskoky, balanc, lezení — podle úrovně", w: 20 },
  { t: "Výzva", d: "spojit pohyby do vlastní linky na dráze", w: 10 },
  { t: "Protažení", d: "zklidnění a co jsme se dnes naučili", w: 5 },
] as const

/** Sezóna po blocích — návrh osnovy, potvrdit s trenéry. */
const SEASON = [
  { m: "září–říjen", t: "Základy", d: "pády, dopady, rovnováha, první kotoul přes překážku" },
  { m: "listopad–leden", t: "Skoky a přeskoky", d: "přesný skok, přeskok zídky, odraz z jedné nohy" },
  { m: "únor–březen", t: "Výška a lezení", d: "výlez na zeď, ručkování, bezpečný seskok" },
  { m: "duben–červen", t: "Vlastní linka", d: "naučené pohyby spojí do jedné trasy, za hezkého počasí venku" },
] as const

const BRING = ["sportovní oblečení", "boty s měkkou podrážkou", "pití"]

const round5 = (n: number) => Math.max(5, Math.round(n / 5) * 5)

export default function TrainingPlan({ minutes, coach, place }: { minutes: number | null; coach?: string | null; place?: string | null }) {
  const total = minutes && minutes > 20 ? minutes : 60
  const sum = PARTS.reduce((a, x) => a + x.w, 0)
  const mins = PARTS.map((x) => round5((x.w / sum) * total))
  const [view, setView] = useState<"one" | "season">("one")
  let at = 0
  return (
    <aside className={p.plan} aria-labelledby="trenink-schema">
      <div className={p.tabs} role="tablist" aria-label="Co uvidíš">
        <button type="button" role="tab" aria-selected={view === "one"} onClick={() => setView("one")}>
          Jeden trénink
        </button>
        <button type="button" role="tab" aria-selected={view === "season"} onClick={() => setView("season")}>
          Celá sezóna
        </button>
      </div>
      <h4 id="trenink-schema" className={p.title}>
        {view === "one" ? "Jak vypadá trénink" : "Co se za rok naučí"}
      </h4>
      <p className={p.lead}>
        {view === "one"
          ? `${total} minut s trenérem. Skupiny podle věku a zkušeností, každý začíná tam, kde je.`
          : "Každý blok staví na předchozím. Pokročilejší dostanou těžší varianty, nikdo se nenudí."}
      </p>

      {view === "season" ? (
        <ol className={p.season}>
          {SEASON.map((x, i) => (
            <li key={x.t} data-i={i}>
              <i>{x.m}</i>
              <b>{x.t}</b>
              <small>{x.d}</small>
            </li>
          ))}
        </ol>
      ) : (
      <>

      <div className={p.bar} role="img" aria-label={PARTS.map((x, i) => `${x.t} ${mins[i]} min`).join(", ")}>
        {PARTS.map((x, i) => (
          <span key={x.t} style={{ flexGrow: x.w }} data-i={i}>
            <b>{String(i + 1).padStart(2, "0")}</b>
          </span>
        ))}
      </div>
      <div className={p.scale} aria-hidden="true">
        <span>0</span>
        <span>{Math.round(total / 2)}</span>
        <span>{total} min</span>
      </div>

      <div className={p.card}>
        <span className={p.tape} aria-hidden="true" />
        <p className={p.cardHead}>
          <span>Plán tréninku</span>
          <small>{total} min</small>
        </p>
        <ol className={p.rows}>
          {PARTS.map((x, i) => {
            const from = at
            at += mins[i]
            return (
              <li key={x.t} data-core={i === 1 || i === 2 || undefined}>
                <i>
                  {from}–{Math.min(at, total)}′
                </i>
                <span>
                  <b>{x.t}</b>
                  <small>{x.d}</small>
                </span>
              </li>
            )
          })}
        </ol>
      </div>
      </>
      )}

      <dl className={p.facts}>
        {coach ? (
          <div>
            <dt>Trenér</dt>
            <dd>{coach}</dd>
          </div>
        ) : null}
        {place ? (
          <div>
            <dt>Kde</dt>
            <dd>{place}</dd>
          </div>
        ) : null}
        <div>
          <dt>S sebou</dt>
          <dd>{BRING.join(", ")}</dd>
        </div>
      </dl>
    </aside>
  )
}
