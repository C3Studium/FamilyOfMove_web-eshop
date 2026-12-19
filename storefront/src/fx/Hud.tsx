"use client"

/**
 * Panel pro vývoj z ValeCMS, napojený na náš FX engine: režim, proč, snímky
 * z hlídače, výsledek testu a co je registrované. Tlačítka přepnou režim
 * (cookie + obnovení), „auto" vrátí detekci.
 *
 * Zapíná se ve Studiu (Nastavení → Vývoj) a vidí ho jen přihlášený správce;
 * rozhoduje server. Při vývoji stačí adresa s `?fx=hud`.
 */
import { useEffect } from "react"
import { FxHud, type FxHudEngine } from "@c3studium/valecms/fx"

import { clearCookie, frameStats, getFx, listFx, MODES, onFx, onRegistry } from "./core"
import { onRest } from "./rest"

const engine: FxHudEngine = {
  modes: [...MODES, "auto"],
  setMode(mode) {
    const u = new URL(location.href)
    if (mode === "auto") clearCookie()
    u.searchParams.set("fx", mode)
    location.href = u.toString()
  },
  state() {
    const { mode, source, reason, gpu, bench } = getFx()
    return { mode, why: `${source}:${reason}`, gpu, bench }
  },
  stats() {
    const s = frameStats()
    return s.windows ? s : null
  },
  effects: () =>
    listFx().map(({ name, level, spec }) => ({
      name,
      level,
      note: `${spec.kind}/${spec.weight}${spec.essential ? "/essential" : ""}`,
    })),
  subscribe(changed) {
    const offMode = onFx(changed)
    const offList = onRegistry(changed)
    return () => {
      offMode()
      offList()
    }
  },
}

export default function Hud() {
  // Klid slabších počítačů hlídat na každé stránce, i bez panelu
  // (tahle komponenta je v kořenovém layoutu).
  useEffect(() => onRest(() => undefined), [])

  return <FxHud engine={engine} />
}
