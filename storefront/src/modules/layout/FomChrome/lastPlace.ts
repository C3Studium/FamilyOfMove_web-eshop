"use client"

import { usePathname } from "next/navigation"
import { useEffect, useState } from "react"

/**
 * „Kde jsi byl naposledy" pro přihlášené (klient 17. 12. 2026). Každá
 * navštívená stránka se zapíše do localStorage. Přednost má místo z minulé
 * návštěvy (přečtené při prvním načtení v relaci a držené celou relaci);
 * dokud žádné není, poslouží předchozí stránka v téhle relaci.
 */
export type LastPlace = { to: string; label: string }

const KEY = "fom:posledni"
const START = "fom:posledni:relace"
const withoutCountry = (path: string) => path.replace(/^\/[a-z]{2}(?=\/|$)/i, "") || "/"
/** Pokladna, košík a zkušební trénink nejsou místa, kam se chce člověk vracet. */
const SKIP = /^\/(checkout|cart|order|zkusebni-trenink)(\/|$)/

const read = (raw: string | null): LastPlace | null => {
  try {
    const value = raw ? JSON.parse(raw) : null
    return value && typeof value.to === "string" && typeof value.label === "string" ? value : null
  } catch {
    return null
  }
}

export function useLastPlace(enabled: boolean): { last: LastPlace | null; here: string } {
  const here = withoutCountry(usePathname() ?? "/")
  const [start, setStart] = useState<LastPlace | null>(null)
  const [prev, setPrev] = useState<LastPlace | null>(null)

  useEffect(() => {
    if (!enabled) return
    try {
      let raw = sessionStorage.getItem(START)
      if (raw === null) {
        raw = localStorage.getItem(KEY) ?? "null"
        sessionStorage.setItem(START, raw)
      }
      setStart(read(raw))
    } catch {}
  }, [enabled])

  useEffect(() => {
    if (!enabled) return
    try {
      const stored = read(localStorage.getItem(KEY))
      if (stored && stored.to !== here) setPrev(stored)
    } catch {}
    if (here === "/" || SKIP.test(here)) return
    // Titulek dokumentu doběhne až po vykreslení stránky.
    const timer = window.setTimeout(() => {
      const label = document.title.split(" | ")[0]?.trim()
      if (!label) return
      try {
        localStorage.setItem(KEY, JSON.stringify({ to: here, label } satisfies LastPlace))
      } catch {}
    }, 900)
    return () => window.clearTimeout(timer)
  }, [enabled, here])

  const last = start && start.to !== here ? start : prev && prev.to !== here ? prev : null
  return { last, here }
}
