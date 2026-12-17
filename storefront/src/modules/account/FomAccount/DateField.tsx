"use client"

/*
 * Pole data: jeden rámeček, uvnitř zvlášť den, měsíc a rok (píše se jen
 * číslo, kurzor sám skočí dál), vpravo ikona, která pod polem otevře
 * kalendář. Hodnota ven je ISO „RRRR-MM-DD", nebo "" dokud datum není celé.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react"
import { createPortal } from "react-dom"

import { cx, ui } from "./ui"
import d from "./dateField.module.scss"

const MONTHS = ["leden", "únor", "březen", "duben", "květen", "červen", "červenec", "srpen", "září", "říjen", "listopad", "prosinec"]
const WEEK = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"]

const pad = (n: number) => String(n).padStart(2, "0")
const isoOf = (y: number, m: number, day: number) => `${y}-${pad(m)}-${pad(day)}`
const daysIn = (y: number, m: number) => new Date(y, m, 0).getDate()

/** Dnešek jako ISO (místní čas). */
export function todayIso() {
  const t = new Date()
  return isoOf(t.getFullYear(), t.getMonth() + 1, t.getDate())
}

/** Kde otevřít prázdný kalendář data narození: leden před osmi lety. */
export const bornView = () => `${new Date().getFullYear() - 8}-01-01`

function split(iso: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  return m ? { dd: m[3], mm: m[2], yy: m[1] } : null
}

/** Celé platné datum → ISO, jinak "". */
function compose(dd: string, mm: string, yy: string) {
  const day = +dd
  const m = +mm
  const y = +yy
  if (yy.length !== 4 || !m || m > 12 || !day || day > daysIn(y, m)) return ""
  return isoOf(y, m, day)
}

type Props = {
  id: string
  label: string
  hint?: string
  value: string
  onChange: (e: { target: { value: string } }) => void
  invalid?: boolean
  shake?: number
  error?: string
  /** ISO meze (výběr roku i dnů v kalendáři). */
  min?: string
  max?: string
  /** Měsíc, na kterém se prázdný kalendář otevře (ISO). */
  view?: string
}

export default function DateField({ id, label, hint, value, onChange, invalid, shake = 0, error, min, max, view }: Props) {
  const today = new Date()
  const todayIso = isoOf(today.getFullYear(), today.getMonth() + 1, today.getDate())
  const lo = min ?? `${today.getFullYear() - 100}-01-01`
  const hi = max ?? `${today.getFullYear() + 5}-12-31`

  const [seg, setSeg] = useState(() => split(value) ?? { dd: "", mm: "", yy: "" })
  const [open, setOpen] = useState(false)
  const start = split(value) ?? split(view ?? "") ?? split(todayIso)!
  const [cal, setCal] = useState({ y: +start.yy, m: +start.mm })

  const wrap = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  /*
   * Kalendář se vykreslí do nejbližšího dialogu (nebo body), ne do pole:
   * formuláře mají natržený okraj (clip-path) a ten by ho uřízl.
   */
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [at, setAt] = useState<CSSProperties>({})
  const refs = [useRef<HTMLInputElement>(null), useRef<HTMLInputElement>(null), useRef<HTMLInputElement>(null)]

  // Hodnota změněná zvenku (výběr dítěte, reset) přepíše políčka.
  useEffect(() => {
    if (value !== compose(seg.dd, seg.mm, seg.yy)) setSeg(split(value) ?? { dd: "", mm: "", yy: "" })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  useEffect(() => {
    if (!open) return
    const off = (e: PointerEvent) => {
      const n = e.target as Node
      if (!wrap.current?.contains(n) && !pop.current?.contains(n)) setOpen(false)
    }
    document.addEventListener("pointerdown", off)
    return () => document.removeEventListener("pointerdown", off)
  }, [open])

  useLayoutEffect(() => {
    if (!open || !wrap.current) return
    const h = (wrap.current.closest('[role="dialog"]') as HTMLElement | null) ?? document.body
    setHost(h)
    const place = () => {
      const r = box.current?.getBoundingClientRect()
      if (!r) return
      const hr = h === document.body ? { top: 0, left: 0 } : h.getBoundingClientRect()
      const sy = h === document.body ? window.scrollY : h.scrollTop
      const sx = h === document.body ? window.scrollX : h.scrollLeft
      const ph = pop.current?.offsetHeight ?? 340
      const vh = document.documentElement.clientHeight
      const vw = document.documentElement.clientWidth
      const room = vh - r.bottom
      const down = room >= ph + 16
      const up = !down && r.top > ph + 16
      const width = Math.max(280, Math.min(320, r.width))
      // Pole u pravého okraje (telefon na šířku, tři pole vedle sebe) — kalendář
      // nesmí vyjet z obrazovky, zarovná se doprava.
      let left = Math.max(8, Math.min(r.left, vw - width - 8))
      let top = up ? r.top - ph - 8 : r.bottom + 8
      // Nízké okno (telefon naležato): pod ani nad pole se kalendář nevejde —
      // vedle pole (vlevo, je-li místo, jinak vpravo) a svisle v okně.
      if (!down && !up) {
        if (r.left >= width + 16) left = r.left - width - 8
        else if (vw - r.right >= width + 16) left = r.right + 8
        top = Math.max(8, Math.min(r.top, vh - ph - 8))
      }
      setAt({
        position: "absolute",
        left: left - hr.left + sx,
        top: top - hr.top + sy,
        width,
      })
    }
    place()
    const raf = requestAnimationFrame(place)
    window.addEventListener("scroll", place, true)
    window.addEventListener("resize", place)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener("scroll", place, true)
      window.removeEventListener("resize", place)
    }
  }, [open])

  const emit = (next: typeof seg) => {
    setSeg(next)
    const iso = compose(next.dd, next.mm, next.yy)
    if (iso !== value) onChange({ target: { value: iso } })
  }

  const keys = ["dd", "mm", "yy"] as const
  const size = [2, 2, 4]

  const type = (i: number, raw: string) => {
    // Vložené celé datum („24.6.2003", „24/06/2003").
    const full = /^(\d{1,2})\D+(\d{1,2})\D+(\d{4})$/.exec(raw.trim())
    if (full) {
      emit({ dd: pad(+full[1]), mm: pad(+full[2]), yy: full[3] })
      refs[2].current?.focus()
      return
    }
    const sep = /\D$/.test(raw) && raw.replace(/\D/g, "").length > 0
    let v = raw.replace(/\D/g, "").slice(0, size[i])
    // „3" v dni nebo „2" v měsíci už jinou číslicí pokračovat nemůže → doplnit nulu.
    if (i < 2 && v.length === 1 && (sep || +v > (i === 0 ? 3 : 1))) v = `0${v}`
    emit({ ...seg, [keys[i]]: v })
    if (i < 2 && v.length === size[i]) refs[i + 1].current?.focus()
  }

  const onKey = (i: number) => (e: KeyboardEvent<HTMLInputElement>) => {
    const el = e.currentTarget
    if (e.key === "Backspace" && !el.value && i > 0) {
      e.preventDefault()
      refs[i - 1].current?.focus()
    } else if (e.key === "ArrowLeft" && el.selectionStart === 0 && i > 0) {
      e.preventDefault()
      refs[i - 1].current?.focus()
    } else if (e.key === "ArrowRight" && el.selectionStart === el.value.length && i < 2) {
      e.preventDefault()
      refs[i + 1].current?.focus()
    } else if (e.key === "Escape" && open) {
      e.stopPropagation()
      setOpen(false)
    }
  }

  const toggle = () => {
    if (!open) {
      const s = split(value) ?? split(view ?? "") ?? split(todayIso)!
      setCal({ y: +s.yy, m: +s.mm })
    }
    setOpen((o) => !o)
  }

  const pick = (day: number) => {
    const iso = isoOf(cal.y, cal.m, day)
    setSeg(split(iso)!)
    if (iso !== value) onChange({ target: { value: iso } })
    setOpen(false)
    refs[2].current?.focus()
  }

  const shift = (n: number) =>
    setCal((c) => {
      const t = c.y * 12 + (c.m - 1) + n
      return { y: Math.floor(t / 12), m: (t % 12) + 1 }
    })

  const loY = +lo.slice(0, 4)
  const hiY = +hi.slice(0, 4)
  const years: number[] = []
  for (let y = hiY; y >= loY; y--) years.push(y)

  const first = (new Date(cal.y, cal.m - 1, 1).getDay() + 6) % 7
  const cells: (number | null)[] = [...Array(first).fill(null), ...Array.from({ length: daysIn(cal.y, cal.m) }, (_, i) => i + 1)]
  const prevOk = isoOf(cal.y, cal.m, 1) > lo
  const nextOk = isoOf(cal.y, cal.m, daysIn(cal.y, cal.m)) < hi

  return (
    <div
      ref={wrap}
      className={cx(ui.fd, invalid && ui.fdErr, d.date)}
      data-s={invalid ? shake % 2 : undefined}
      data-invalid={invalid || undefined}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation()
          setOpen(false)
        }
      }}
    >
      <label htmlFor={id}>
        {label}
        {hint && <em>{hint}</em>}
      </label>
      <div className={d.anchor}>
      <div ref={box} className={d.box} data-open={open || undefined} role="group" aria-label={label}>
        {keys.map((key, i) => (
          <span key={key} className={d.part}>
            {i > 0 && (
              <span className={d.dot} aria-hidden="true">
                .
              </span>
            )}
            <input
              ref={refs[i]}
              id={i === 0 ? id : `${id}-${key}`}
              className={d.seg}
              data-k={key}
              inputMode="numeric"
              autoComplete={["bday-day", "bday-month", "bday-year"][i]}
              placeholder={["DD", "MM", "RRRR"][i]}
              aria-label={["Den", "Měsíc", "Rok"][i]}
              aria-invalid={invalid || undefined}
              value={seg[key]}
              onChange={(e) => type(i, e.target.value)}
              onKeyDown={onKey(i)}
              onFocus={(e) => e.currentTarget.select()}
            />
          </span>
        ))}
        <button type="button" className={d.open} onClick={toggle} aria-expanded={open} aria-controls={`${id}-cal`} aria-label="Vybrat v kalendáři">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3.5" y="5" width="17" height="15.5" />
            <path d="M3.5 10h17M8 3v4M16 3v4" />
          </svg>
        </button>
      </div>

      {open && host && createPortal(
        <div ref={pop} className={d.pop} style={at} id={`${id}-cal`} role="dialog" aria-label="Kalendář" onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation()
            setOpen(false)
            refs[0].current?.focus()
          }
        }}>
          <div className={d.nav}>
            <button type="button" onClick={() => shift(-1)} disabled={!prevOk} aria-label="Předchozí měsíc">
              ‹
            </button>
            <select value={cal.m} onChange={(e) => setCal((c) => ({ ...c, m: +e.target.value }))} aria-label="Měsíc">
              {MONTHS.map((n, i) => (
                <option key={n} value={i + 1}>
                  {n}
                </option>
              ))}
            </select>
            <select value={cal.y} onChange={(e) => setCal((c) => ({ ...c, y: +e.target.value }))} aria-label="Rok">
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
            <button type="button" onClick={() => shift(1)} disabled={!nextOk} aria-label="Další měsíc">
              ›
            </button>
          </div>
          <div className={d.grid}>
            {WEEK.map((w) => (
              <span key={w} className={d.wd}>
                {w}
              </span>
            ))}
            {cells.map((day, i) => {
              if (!day) return <span key={`e${i}`} />
              const iso = isoOf(cal.y, cal.m, day)
              return (
                <button
                  key={iso}
                  type="button"
                  className={d.day}
                  aria-pressed={iso === value}
                  data-today={iso === todayIso || undefined}
                  disabled={iso < lo || iso > hi}
                  onClick={() => pick(day)}
                >
                  {day}
                </button>
              )
            })}
          </div>
        </div>,
        host
      )
}
      </div>
      {invalid && error && <span className={ui.em}>{error}</span>}
    </div>
  )
}
