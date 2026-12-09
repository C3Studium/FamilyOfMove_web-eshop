/*
 * Pomocníci účtu (prototyp fom-account › my-account/lib): data, čeština,
 * rozvrh. Bez Reactu — používá je klient i server.
 */
import type { AccountDataSet, DayOff, Kid, Session } from "./types"

/* ── Data ─────────────────────────────────────────────────────────────── */

export const DAYS = ["Ne", "Po", "Út", "St", "Čt", "Pá", "So"]
export const DAYS_LONG = ["neděle", "pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota"]
export const MONTHS_GEN = ["ledna", "února", "března", "dubna", "května", "června", "července", "srpna", "září", "října", "listopadu", "prosince"]
/** Měsíce školního roku, září první. */
export const SCHOOL_MONTHS = ["Zá", "Ří", "Li", "Pr", "Le", "Ún", "Bř", "Du", "Kv", "Če"]
export const schoolMonth = (d: Date) => (d.getMonth() + 4) % 12

export const D = (y: number, m: number, d: number) => new Date(y, m - 1, d)
export const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
export const sameDay = (a: Date, b: Date) => iso(a) === iso(b)
/** 1. 12. / 1. 12. 2026 */
export const df = (d: Date, year = false) => `${d.getDate()}. ${d.getMonth() + 1}.${year ? " " + d.getFullYear() : ""}`
export const startOfWeek = (d: Date) => addDays(d, -((d.getDay() + 6) % 7))
export const ageOf = (born: Date, today: Date) => {
  let a = today.getFullYear() - born.getFullYear()
  if (today < new Date(today.getFullYear(), born.getMonth(), born.getDate())) a--
  return a
}

/* ── Čeština ──────────────────────────────────────────────────────────── */

export const fmt = (n: number) => n.toLocaleString("cs-CZ") + " Kč"
export const years = (n: number) => (n === 1 ? "rok" : n >= 2 && n <= 4 ? "roky" : "let")
export const pieces = (n: number) => (n === 1 ? "kus" : n >= 2 && n <= 4 ? "kusy" : "kusů")
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase()

const VOCATIVE: Record<string, string> = { Jana: "Jano", Petra: "Petro", Jan: "Honzo", Tomáš: "Tomáši", Martin: "Martine", Eva: "Evo", Pavel: "Pavle", Lucie: "Lucie" }
/** „Ahoj, Jano!" — běžná jména; ostatní zůstanou, jak jsou. */
export const vocative = (n: string) => VOCATIVE[n] ?? n

const ACCUSATIVE: Record<string, string> = { Ema: "Emu", Tobiáš: "Tobiáše", Petra: "Petru", Jana: "Janu", Sofie: "Sofii" }
/** „Zapsat Emu / Tobiáše / Ondru" — hrubé pravidlo pro zbytek. */
export const accusative = (n: string) =>
  ACCUSATIVE[n] ??
  (/a$/.test(n) ? n.slice(0, -1) + "u" : /[šžčřjc]$/.test(n) ? n + "e" : /[ei]$/.test(n) ? n : n + "a")

/* ── Rozvrh ───────────────────────────────────────────────────────────── */

export const dayOff = (d: Date, off: DayOff[]) => off.find((o) => d >= o.from && d <= o.to)

/**
 * Všechny tréninky mezi dvěma dny: pravidelné hodiny každého dítěte (bez
 * volných dnů), zapsané náhrady a akce, na které rodina jde. `excused` /
 * `booked` / `joined` jsou změny z účtu (ukázka: localStorage).
 */
export function sessionsBetween(
  from: Date,
  to: Date,
  data: AccountDataSet,
  kids: Kid[],
  excused: string[],
  booked: Record<string, string>,
  joined: string[]
): Session[] {
  const out: Session[] = []
  for (let d = new Date(from); d <= to; d = addDays(d, 1)) {
    if (dayOff(d, data.daysOff)) continue
    for (const k of kids)
      for (const s of k.slots) {
        if (s.d !== d.getDay()) continue
        const id = `${k.id}-${iso(d)}`
        out.push({ id, kid: k.id, date: new Date(d), from: s.from, to: s.to, title: k.group, place: k.place ?? "", excused: excused.includes(id) })
      }
  }
  for (const [mid, kid] of Object.entries(booked)) {
    const m = data.makeups.find((x) => x.id === mid)
    if (m && m.date >= from && m.date <= to)
      out.push({ id: `${mid}-${kid}`, kid, date: m.date, from: m.from, to: m.to, title: m.title, place: m.place, makeup: true })
  }
  for (const r of data.registrations) {
    if (!r.event || (r.open && !joined.includes(r.id)) || r.from < from || r.from > to) continue
    out.push({ id: "ev-" + r.id, kid: r.kid, date: r.from, from: r.time?.split("–")[0] ?? "", to: "", title: r.title, place: r.place, event: true })
  }
  return out.sort((a, b) => +a.date - +b.date || a.from.localeCompare(b.from))
}

/* ── Natržený papír ───────────────────────────────────────────────────── */

/** Seedovaný generátor (Park–Miller) — stejné tvary na serveru i v prohlížeči. */
export function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s = (s * 16807) % 2147483647
    return s / 2147483647
  }
}

/** Lístek: zubatý obrys v procentech (bez Math.sin → hydratace sedí). */
export function tornNote(seed: number, amp = 3, n = 6) {
  const r = rng(seed * 997 + 11)
  const p: [number, number][] = []
  const j = () => (r() - 0.5) * 2 * amp
  const e = (v: number) => Math.max(0, Math.min(100, v))
  for (let i = 0; i < n; i++) p.push([(i / n) * 100, Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([100 - Math.abs(j()), (i / n) * 100])
  for (let i = 0; i < n; i++) p.push([100 - (i / n) * 100, 100 - Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([Math.abs(j()), 100 - (i / n) * 100])
  return "polygon(" + p.map(([x, y]) => `${e(x).toFixed(2)}% ${e(y).toFixed(2)}%`).join(",") + ")"
}

/** Roztřepená pravá hrana výplně tlačítka `.cta`. */
export function edgeMk(seed: number, extra = 0) {
  const r = rng(seed)
  const p = ["0 0"]
  for (let i = 0; i <= 9; i++) {
    const a = 2 + r() * 9 + (r() < 0.2 ? r() * 5 : 0)
    p.push(`calc(100% - ${(a - extra).toFixed(1)}px) ${((i * 100) / 9).toFixed(1)}%`)
  }
  p.push("0 100%")
  return `polygon(${p.join(",")})`
}
