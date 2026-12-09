"use client"

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react"

import { THEME_KEY, resolveTheme, type ThemePref } from "@lib/util/theme"

import s from "./theme.module.scss"

const ICON: Record<ThemePref, ReactElement> = {
  light: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="4.2" />
      <path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6" />
    </svg>
  ),
  dark: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M19.5 14.6A8 8 0 0 1 9.4 4.5a8 8 0 1 0 10.1 10.1z" />
    </svg>
  ),
  system: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path className={s.fill} d="M12 3.5a8.5 8.5 0 0 1 0 17z" />
    </svg>
  ),
}

const OPTIONS: { t: ThemePref; label: string; sub: string; r: number }[] = [
  { t: "light", label: "Světlý", sub: "papír", r: -2 },
  { t: "dark", label: "Tmavý", sub: "beton v noci", r: 1.5 },
  { t: "system", label: "Systém", sub: "podle zařízení", r: -1 },
]

/**
 * Přepínač vzhledu v hlavičce (prototyp `site-header/ThemeSwitch`): tlačítko
 * „Systém ⌄" a pod ním tři přilepené lístky. Šipky a Esc fungují. Volbu
 * ukládá do localStorage a na `<html>` (viz lib/util/theme); při „Systém"
 * sleduje nastavení zařízení i za běhu.
 */
export default function ThemeSwitch() {
  const [pref, setPref] = useState<ThemePref>("system")
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const opts = useRef<(HTMLButtonElement | null)[]>([])

  useEffect(() => {
    setPref((document.documentElement.dataset.themePref as ThemePref) || "system")
  }, [])

  const apply = useCallback((next: ThemePref, animate: boolean) => {
    const html = document.documentElement
    const theme = resolveTheme(next)
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      /* soukromé okno bez úložiště — vzhled platí jen do obnovení */
    }
    if (
      animate &&
      theme !== html.dataset.theme &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      html.classList.add("fom-theme-flip")
      window.setTimeout(() => html.classList.remove("fom-theme-flip"), 500)
    }
    html.dataset.theme = theme
    html.dataset.themePref = next
    setPref(next)
  }, [])

  /* „Systém": přepnutí vzhledu zařízení se projeví hned. */
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)")
    const onChange = () => {
      if ((document.documentElement.dataset.themePref || "system") === "system") apply("system", true)
    }
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [apply])

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(
      () => opts.current[OPTIONS.findIndex((o) => o.t === pref)]?.focus(),
      60
    )
    const outside = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener("click", outside)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("click", outside)
    }
  }, [open, pref])

  const onKey = (event: KeyboardEvent) => {
    const index = opts.current.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === "Escape" && open) {
      event.stopPropagation()
      setOpen(false)
      btn.current?.focus()
    }
    if (event.key === "ArrowDown") {
      event.preventDefault()
      if (!open) setOpen(true)
      else opts.current[(index + 1) % OPTIONS.length]?.focus()
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      opts.current[(index - 1 + OPTIONS.length) % OPTIONS.length]?.focus()
    }
  }

  const current = OPTIONS.find((o) => o.t === pref) ?? OPTIONS[2]

  return (
    <div ref={box} className={s.theme} data-open={open || undefined} onKeyDown={onKey}>
      <button
        ref={btn}
        type="button"
        className={s.btn}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Vzhled: ${current.label}`}
        onClick={() => setOpen((o) => !o)}
      >
        {ICON[pref]}
        <span className={s.label}>{current.label}</span>
        <i className={s.chev} aria-hidden="true" />
      </button>
      <div className={s.menu} role="menu" aria-label="Vzhled">
        {OPTIONS.map((o, i) => (
          <button
            key={o.t}
            ref={(el) => {
              opts.current[i] = el
            }}
            type="button"
            role="menuitemradio"
            aria-checked={pref === o.t}
            tabIndex={open ? 0 : -1}
            className={s.opt}
            style={{ ["--r" as string]: `${o.r}deg`, ["--d" as string]: `${i * 0.05}s` }}
            onClick={() => {
              apply(o.t, true)
              setOpen(false)
              btn.current?.focus()
            }}
          >
            {ICON[o.t]}
            <span>
              <b>{o.label}</b>
              <small>{o.sub}</small>
            </span>
            <i aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  )
}
