"use client"

import { useEffect, useRef, useState } from "react"

import { GROUPS, KID_COLORS } from "../demoData"
import { ageOf, iso } from "../lib"
import type { Kid } from "../types"
import { Arrow, Field, FieldGrid, cx, ui } from "../ui"
import type { AccountArea } from "../useArea"
import { useForm } from "../useForm"
import s from "./kids.module.scss"
import DateField, { bornView } from "../DateField"

/**
 * Lístek z boku: přidat dítě / upravit dítě. Nové dítě čeká, až ho trenér
 * zařadí do skupiny. UKÁZKA: ukládá se v prohlížeči (`useArea`).
 */
export default function KidSheet({
  open,
  kidId,
  area: a,
  parentName,
  onClose,
  toast,
}: {
  open: boolean
  kidId?: string
  area: AccountArea
  parentName: string
  onClose: () => void
  toast: (k: string, t: string) => void
}) {
  const k = kidId ? a.kid(kidId) : undefined
  const f = useForm({ first: "", last: "", born: "", insurer: "", group: GROUPS[0], health: "", tel: "" })
  const [key, setKey] = useState(0)
  const panel = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    opener.current = document.activeElement as HTMLElement | null
    f.setV({
      first: k?.first ?? "",
      last: k?.last ?? parentName.split(" ").slice(1).join(" "),
      born: k ? iso(k.born) : "",
      insurer: k?.insurer ?? "",
      group: GROUPS[0],
      health: k?.health ?? "",
      tel: k?.contacts[0]?.tel ?? "",
    })
    setKey((x) => x + 1)
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    addEventListener("keydown", esc)
    const t = window.setTimeout(() => document.getElementById("kFirst")?.focus({ preventScroll: true }), 300)
    // Stránka pod lístkem se neposouvá.
    const html = document.documentElement
    const prev = html.style.overflow
    html.style.overflow = "hidden"
    return () => {
      removeEventListener("keydown", esc)
      window.clearTimeout(t)
      html.style.overflow = prev
      opener.current?.focus?.({ preventScroll: true })
    }
  }, [open, kidId]) // eslint-disable-line react-hooks/exhaustive-deps

  const submit = () => {
    const born = f.v.born ? new Date(f.v.born) : null
    const age = born ? ageOf(born, a.today) : -1
    if (!f.check({ first: !f.v.first.trim(), last: !f.v.last.trim(), born: age < 4 || age > 18, insurer: !f.v.insurer })) return
    const base = { first: f.v.first.trim(), last: f.v.last.trim(), born: born as Date, insurer: f.v.insurer, health: f.v.health.trim() }
    if (k) {
      if (a.isOwnKid(k.id)) a.updateKid(k.id, base)
      else toast("Uloženo (ukázka)", "U ukázkových dětí se změny jen předvedou.")
      onClose()
      return
    }
    const [color, textColor] = KID_COLORS[a.kids.length % KID_COLORS.length]
    const kid: Kid = {
      id: "k" + Date.now().toString(36),
      ...base,
      color,
      textColor,
      group: "",
      slots: [],
      wantedGroup: f.v.group,
      contacts: f.v.tel ? [{ name: parentName, rel: "rodič", tel: f.v.tel }] : [],
      consents: { photo: false, alone: false, share: true },
    }
    a.addKid(kid)
    onClose()
    toast("Přidáno", `${kid.first} je v klanu. Trenér se ozve kvůli zařazení.`)
  }

  return (
    <aside className={cx(s.sheet, open && s.sheetOn)} aria-hidden={!open} inert={!open} aria-label={k ? "Upravit dítě" : "Přidat dítě"}>
      <div className={s.scrim} onClick={onClose} />
      <div ref={panel} className={s.panel} role="dialog" aria-modal="true" aria-labelledby="kSheetTitle">
        <button type="button" className={s.x} onClick={onClose} aria-label="Zavřít">
          ✕
        </button>
        <h3 id="kSheetTitle">{k ? "Upravit" : "Přidat dítě"}</h3>
        <p className={ui.mkr} style={{ fontSize: 19 }}>
          {k ? (
            k.first
          ) : (
            <>
              nový člen <b className={ui.hl}>klanu</b>
            </>
          )}
        </p>
        <form
          key={key}
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <FieldGrid>
            <Field id="kFirst" label="Jméno" autoComplete="off" value={f.v.first} onChange={f.set("first")} invalid={f.err.first} shake={f.shake} error="Doplň jméno." />
            <Field id="kLast" label="Příjmení" autoComplete="off" value={f.v.last} onChange={f.set("last")} invalid={f.err.last} shake={f.shake} error="Doplň příjmení." />
            <DateField id="kBorn" label="Datum narození" view={bornView()} max={iso(a.today)} value={f.v.born} onChange={f.set("born")} invalid={f.err.born} shake={f.shake} error="Vyplň datum (4–18 let)." />
            <Field
              id="kIns"
              label="Pojišťovna"
              value={f.v.insurer}
              onChange={f.set("insurer") as never}
              invalid={f.err.insurer}
              shake={f.shake}
              error="Vyber pojišťovnu."
              options={[{ value: "", label: "Vyber…" }, ...a.data.insurers.map((i) => ({ value: i.code, label: `${i.code} · ${i.short}` }))]}
            />
            {!k && (
              <Field id="kWant" wide label="Kam chce chodit" hint="nepovinné" value={f.v.group} onChange={f.set("group") as never} options={GROUPS.map((g) => ({ value: g, label: g }))} />
            )}
            <Field
              id="kHealth"
              wide
              multiline
              label="Zdravotní info pro trenéra"
              hint="nepovinné"
              placeholder="Alergie, astma, cokoli, co má trenér vědět…"
              value={f.v.health}
              onChange={f.set("health") as never}
            />
            <Field id="kTel" wide type="tel" label="Kontakt v nouzi" placeholder="+420" value={f.v.tel} onChange={f.set("tel")} />
          </FieldGrid>
          <button className={cx(ui.cta, ui.ctaK, ui.ctaW)} type="submit">
            <span>{k ? "Uložit" : "Přidat dítě"}</span>
            <Arrow />
          </button>
        </form>
      </div>
    </aside>
  )
}
