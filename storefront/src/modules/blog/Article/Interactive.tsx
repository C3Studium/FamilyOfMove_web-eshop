"use client"

import type { CSSProperties } from "react"
import { useEffect, useRef, useState } from "react"

import s from "./style.module.scss"

/**
 * Proužek nahoře, kolik článku je přečteno (prototyp `.prog-top`).
 * Měří se scroll dokumentu proti `clientHeight` (ne `innerHeight` — lišta
 * Safari ho mění při každém posunu); kreslí se `scaleX`, ne šířkou.
 */
export function Progress() {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    let raf = 0
    const update = () => {
      raf = 0
      const h = document.documentElement
      const max = h.scrollHeight - h.clientHeight
      const p = max > 0 ? Math.min(1, Math.max(0, h.scrollTop / max)) : 0
      if (ref.current) ref.current.style.transform = `scaleX(${p.toFixed(4)})`
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update)
    }
    update()
    window.addEventListener("scroll", onScroll, { passive: true })
    window.addEventListener("resize", onScroll)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener("scroll", onScroll)
      window.removeEventListener("resize", onScroll)
    }
  }, [])
  return (
    <div className={s.progTop} aria-hidden="true">
      <i ref={ref} />
    </div>
  )
}

/**
 * Sdílení (prototyp `.share`): první tlačítko otevře nativní sdílení
 * (Web Share API), a kde není, zkopíruje odkaz; Facebook a WhatsApp jsou
 * obyčejné odkazy do nového okna.
 */
export function Share({
  title,
  labels,
}: {
  title: string
  labels: { copy: string; share: string; copied: string; fb: string; wa: string }
}) {
  const [canShare, setCanShare] = useState(false)
  const [url, setUrl] = useState("")
  const [toast, setToast] = useState(false)
  const timer = useRef(0)

  useEffect(() => {
    setUrl(window.location.href.split("#")[0])
    setCanShare(typeof navigator !== "undefined" && typeof navigator.share === "function")
    return () => window.clearTimeout(timer.current)
  }, [])

  const copy = async () => {
    const href = window.location.href.split("#")[0]
    if (canShare) {
      try {
        await navigator.share({ title, url: href })
        return
      } catch (e) {
        if ((e as DOMException)?.name === "AbortError") return
      }
    }
    try {
      await navigator.clipboard.writeText(href)
    } catch {
      // bez schránky (http, starý prohlížeč): aspoň vybrat adresu nejde — zůstane hláška
    }
    setToast(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setToast(false), 2400)
  }

  const enc = encodeURIComponent(url)
  return (
    <div className={s.share}>
      <button type="button" onClick={copy} aria-label={canShare ? labels.share : labels.copy}>
        {canShare ? (
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3v12M7 8l5-5 5 5" />
            <path d="M5 13v7h14v-7" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M10 14a4 4 0 0 0 5.6 0l3-3a4 4 0 0 0-5.6-5.6l-1 1" />
            <path d="M14 10a4 4 0 0 0-5.6 0l-3 3a4 4 0 0 0 5.6 5.6l1-1" />
          </svg>
        )}
      </button>
      <a
        href={`https://www.facebook.com/sharer/sharer.php?u=${enc}`}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={labels.fb}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M14 8h3V4h-3a4 4 0 0 0-4 4v2H7v4h3v6h4v-6h3l1-4h-4V8z" />
        </svg>
      </a>
      <a href={`https://wa.me/?text=${enc}`} target="_blank" rel="noopener noreferrer" aria-label={labels.wa}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 20l1.3-4A8 8 0 1 1 8 18.7z" />
          <path d="M9 9c0 3 3 6 6 6l1-1.5-2-1-1 1c-1 0-2.5-1.5-2.5-2.5l1-1-1-2z" />
        </svg>
      </a>
      <span className={s.toast} role="status" aria-live="polite" data-on={toast ? "1" : "0"}>
        {toast ? labels.copied : ""}
      </span>
    </div>
  )
}

/**
 * Odškrtávací lístek („Zkus doma"). Stav si pamatuje prohlížeč
 * (`localStorage`, klíč podle článku), jako prototyp.
 */
export function Checklist({
  storageKey,
  title,
  items,
  note,
  edge,
  labels,
}: {
  storageKey: string
  title?: string
  items: { title: string; text: string }[]
  note?: string
  edge: string
  labels: { done: string; progress: (n: number, total: number) => string }
}) {
  const [done, setDone] = useState<number[]>([])
  useEffect(() => {
    try {
      const v = JSON.parse(localStorage.getItem(storageKey) || "[]")
      if (Array.isArray(v)) setDone(v.filter((x) => typeof x === "number"))
    } catch {
      /* poškozený záznam = začít znovu */
    }
  }, [storageKey])

  const toggle = (i: number, on: boolean) => {
    setDone((prev) => {
      const next = on ? Array.from(new Set([...prev, i])) : prev.filter((x) => x !== i)
      try {
        localStorage.setItem(storageKey, JSON.stringify(next))
      } catch {
        /* soukromé okno bez úložiště */
      }
      return next
    })
  }

  const n = done.filter((i) => i < items.length).length
  const msg = n === items.length && n > 0 ? labels.done : n ? labels.progress(n, items.length) : ""
  return (
    <div className={`${s.note} ${s.tape} ${s.home}`} style={{ "--nc": edge } as CSSProperties}>
      {title ? <h3 className={s.homeH}>{title}</h3> : null}
      {items.map((it, i) => (
        <label key={i}>
          <input type="checkbox" checked={done.includes(i)} onChange={(e) => toggle(i, e.target.checked)} />
          <span>
            <b>{it.title}</b>
            <br />
            {it.text}
          </span>
          <em>{String(i + 1).padStart(2, "0")}</em>
        </label>
      ))}
      <p className={s.done} aria-live="polite">
        {msg}
      </p>
      {note ? <p className={s.homeNote}>{note}</p> : null}
    </div>
  )
}
