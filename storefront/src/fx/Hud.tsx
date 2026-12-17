"use client"

/**
 * Panel FX enginu — `?fx=hud` (zapne a zapamatuje), `?fx=hud-off` vypne.
 * Režim, proč, snímky z hlídače, výsledek testu, co je registrované a v jaké
 * úrovni. Tlačítka přepnou režim (cookie + obnovení), „auto" vrátí detekci.
 * Pro ladění na skutečném stroji klienta; běžný návštěvník ho nikdy nevidí.
 */
import { useEffect, useState } from "react"

import { clearCookie, frameStats, getFx, listFx, MODES, onFx, onRegistry, type FxMode } from "./core"
import { onRest } from "./rest"

const KEY = "fom_fx_hud"

export default function FxHud() {
  const [on, setOn] = useState(false)
  const [, force] = useState(0)

  // Klid slabších počítačů hlídat na každé stránce (panel je v kořenovém layoutu).
  useEffect(() => onRest(() => undefined), [])

  useEffect(() => {
    const q = new URLSearchParams(location.search).get("fx")
    try {
      if (q === "hud") localStorage.setItem(KEY, "1")
      if (q === "hud-off") localStorage.removeItem(KEY)
      setOn(localStorage.getItem(KEY) === "1")
    } catch {
      setOn(q === "hud")
    }
  }, [])

  useEffect(() => {
    if (!on) return
    const bump = () => force((n) => n + 1)
    const offA = onFx(bump)
    const offB = onRegistry(bump)
    const t = window.setInterval(bump, 1000)
    return () => {
      offA()
      offB()
      window.clearInterval(t)
    }
  }, [on])

  if (!on) return null
  const st = getFx()
  const f = frameStats()
  const pick = (m: FxMode | "auto") => {
    const u = new URL(location.href)
    if (m === "auto") clearCookie()
    u.searchParams.set("fx", m)
    location.href = u.toString()
  }
  const items = listFx()
  return (
    <div
      style={{
        position: "fixed",
        left: 10,
        bottom: 70,
        zIndex: 2147483000,
        font: "11px/1.35 ui-monospace, Menlo, Consolas, monospace",
        color: "#e8ff3a",
        background: "rgba(10,10,10,.86)",
        padding: "8px 10px",
        borderRadius: 6,
        maxWidth: 300,
        pointerEvents: "auto",
      }}
      data-lenis-prevent
    >
      <div>
        <b>FX {st.mode}</b> · {st.source}:{st.reason}
      </div>
      <div>
        {f.windows ? `${f.fps} fps · p50 ${f.p50} ms · pomalé ${f.slowPct} %` : "snímky: čeká"}
        {st.bench != null ? ` · test ${st.bench} ms` : ""}
      </div>
      {st.gpu ? <div style={{ opacity: 0.7 }}>{st.gpu}</div> : null}
      <div style={{ display: "flex", gap: 4, margin: "6px 0" }}>
        {[...MODES, "auto" as const].map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => pick(m)}
            style={{
              font: "inherit",
              padding: "2px 6px",
              border: "1px solid currentColor",
              borderRadius: 3,
              background: m === st.mode ? "#e8ff3a" : "transparent",
              color: m === st.mode ? "#000" : "#e8ff3a",
              cursor: "pointer",
            }}
          >
            {m}
          </button>
        ))}
      </div>
      {items.map((e, i) => (
        <div key={e.name + i} style={{ opacity: e.level === "fallback" ? 0.5 : 1 }}>
          {e.level === "full" ? "●" : e.level === "preset" ? "◐" : "○"} {e.name}{" "}
          <span style={{ opacity: 0.6 }}>
            {e.spec.kind}/{e.spec.weight}
            {e.spec.essential ? "/essential" : ""}
          </span>
        </div>
      ))}
    </div>
  )
}
