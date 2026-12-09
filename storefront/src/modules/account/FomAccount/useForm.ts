"use client"

import { useState } from "react"

/** Malý pomocník formuláře: hodnoty, chyby polí a „zatřes" čítač, který animaci chyby přehraje znovu. */
export function useForm<T extends Record<string, string | boolean>>(initial: T) {
  const [v, setV] = useState<T>(initial)
  const [err, setErr] = useState<Partial<Record<keyof T, boolean>>>({})
  const [shake, setShake] = useState(0)
  const set =
    <K extends keyof T>(k: K) =>
    (e: { target: { value: string; checked?: boolean; type?: string } }) =>
      setV((p) => ({ ...p, [k]: e.target.type === "checkbox" ? !!e.target.checked : e.target.value }))
  /** true = v pořádku; jinak označí pole, zatřese jimi a zaměří první. */
  const check = (rules: Partial<Record<keyof T, boolean>>) => {
    setErr(rules)
    const bad = Object.values(rules).some(Boolean)
    if (bad) {
      setShake((n) => n + 1)
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>("[data-invalid] input, [data-invalid] select")?.focus()
      )
    }
    return !bad
  }
  return { v, setV, set, err, shake, check }
}

export const mailOk = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim())
