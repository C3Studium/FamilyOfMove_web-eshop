"use client"

/*
 * Nastavení — /account/nastaveni (dřív /account/profile a /account/addresses).
 *
 * Z Medusy: jméno, telefon (`updateCustomer`), fakturační adresa
 * (`add/updateCustomerAddress`), IČO (metadata zákazníka), heslo
 * (/api/account/password), fotka (`saveCustomerPhoto`), smazání účtu
 * (`deleteAccount`). E-mail Medusa měnit nedovolí — jen ukážeme.
 * Upozornění jsou zatím jen v prohlížeči (UKÁZKA). V předváděcím účtu se
 * všechno jen předvede.
 */
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState, useTransition } from "react"

import { addCustomerAddress, deleteAccount, updateCustomer, updateCustomerAddress } from "@lib/data/customer"

import { signoutToBye } from "../actions"
import AvatarFace from "../Avatar"
import { useAccount, type Avatar } from "../context"
import type { Notifications } from "../useArea"
import { useForm } from "../useForm"
import { Field, FieldGrid, Hl, Meter, PageHead, SectionHead, Switch, cx, ui } from "../ui"
import s from "./settings.module.scss"

const NOTIF: [keyof Notifications, string, string][] = [
  ["remind", "Připomenout trénink", "Den předem v 18:00, ať nic nezapomenete."],
  ["sms", "…a taky SMS", "Jen když je trénink zrušený na poslední chvíli."],
  ["pay", "Platby před splatností", "7 dní předem + v den splatnosti."],
  ["camps", "Tábory jako první", "Přihlášky otevíráme členům o týden dřív."],
  ["news", "Novinky z klanu", "Max. 2× měsíčně, nový merch a akce."],
]

const AVATARS: Avatar[] = ["ini", "fom", "ball", "tape"]

export default function Settings() {
  const p = useAccount()
  const { area: a, user } = p
  const router = useRouter()
  const file = useRef<HTMLInputElement>(null)
  const [saving, startSaving] = useTransition()
  const f = useForm({
    first: user.first,
    last: user.last,
    email: user.email,
    phone: user.phone,
    street: user.address.street,
    zip: user.address.zip,
    city: user.address.city,
    company: !!(user.address.company || user.ico),
    ico: user.ico,
    companyName: user.address.company,
  })
  const pw = useForm({ old: "", next: "" })
  const [saved, setSaved] = useState<"" | "p" | "w">("")
  const [err, setErr] = useState<{ p?: string; w?: string; del?: string }>({})
  const [del, setDel] = useState(false)
  useEffect(() => {
    if (!saved) return
    const t = setTimeout(() => setSaved(""), 1800)
    return () => clearTimeout(t)
  }, [saved])
  const str = (k: keyof typeof f.v) => String(f.v[k] ?? "")
  const name = `${user.first} ${user.last}`.trim() || user.email

  const saveProfile = () => {
    const v = f.v
    if (!f.check({ first: !v.first.trim(), last: !v.last.trim() })) return
    setErr({})
    startSaving(async () => {
      try {
        if (!p.demo) {
          await updateCustomer({
            first_name: v.first.trim(),
            last_name: v.last.trim(),
            phone: v.phone.trim(),
            // Medusa metadata slučuje — prázdná hodnota klíč vyprázdní.
            metadata: { ico: v.company ? v.ico.trim() : "" },
          })
          if (v.street.trim() || v.city.trim() || v.zip.trim() || user.address.id) {
            const fd = new FormData()
            fd.set("first_name", v.first.trim())
            fd.set("last_name", v.last.trim())
            fd.set("company", v.company ? v.companyName.trim() : "")
            fd.set("address_1", v.street.trim())
            fd.set("city", v.city.trim())
            fd.set("postal_code", v.zip.trim())
            fd.set("country_code", user.address.country || p.countryCode || "cz")
            fd.set("phone", v.phone.trim())
            const r = user.address.id
              ? await updateCustomerAddress({ addressId: user.address.id }, fd)
              : await addCustomerAddress({ isDefaultBilling: true, isDefaultShipping: true }, fd)
            if (r && r.success === false) throw new Error(r.error)
          }
          router.refresh()
        }
        p.setUser({
          first: v.first.trim(),
          last: v.last.trim(),
          phone: v.phone.trim(),
          ico: v.company ? v.ico.trim() : "",
          address: { ...user.address, street: v.street.trim(), zip: v.zip.trim(), city: v.city.trim(), company: v.company ? v.companyName.trim() : "" },
        })
        setSaved("p")
      } catch {
        setErr({ p: "Uložit se to nepovedlo. Zkus to prosím znovu." })
      }
    })
  }

  const changePassword = () => {
    if (!pw.check({ old: !pw.v.old, next: pw.v.next.length < 8 || !/\d/.test(pw.v.next) })) return
    setErr({})
    startSaving(async () => {
      if (!p.demo) {
        const res = await fetch("/api/account/password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ old_password: pw.v.old, new_password: pw.v.next, confirm_password: pw.v.next }),
        }).catch(() => null)
        if (!res?.ok) {
          const data = res ? await res.json().catch(() => ({})) : {}
          setErr({ w: (data as { message?: string })?.message || "Heslo se nepovedlo změnit." })
          return
        }
      }
      pw.setV({ old: "", next: "" })
      setSaved("w")
    })
  }

  const deleteNow = () => {
    startSaving(async () => {
      if (p.demo) {
        p.toast("Smazání účtu", "V ukázce se účet nemaže.")
        setDel(false)
        return
      }
      const r = await deleteAccount()
      if (!r.success) {
        setErr({ del: r.message || "Účet se nepodařilo smazat. Napiš nám prosím." })
        return
      }
      await signoutToBye(p.countryCode)
    })
  }

  return (
    <>
      <PageHead
        title="NASTAVENÍ"
        marker={
          <>
            tvoje údaje, <Hl>tvoje pravidla</Hl>
          </>
        }
      />
      <div className={s.grid}>
        <div>
          <section className={ui.blk} id="udaje">
            <SectionHead n={1} title="Osobní údaje" />
            <form
              noValidate
              onSubmit={(e) => {
                e.preventDefault()
                saveProfile()
              }}
            >
              <FieldGrid>
                <Field id="sFirst" label="Jméno" autoComplete="given-name" value={str("first")} onChange={f.set("first")} invalid={f.err.first} shake={f.shake} error="Doplň jméno." />
                <Field id="sLast" label="Příjmení" autoComplete="family-name" value={str("last")} onChange={f.set("last")} invalid={f.err.last} shake={f.shake} error="Doplň příjmení." />
                <Field id="sMail" wide type="email" label="E-mail" hint="změníme na požádání" readOnly value={str("email")} />
                <Field id="sTel" wide type="tel" label="Telefon" autoComplete="tel" value={str("phone")} onChange={f.set("phone")} />
              </FieldGrid>
              <div id="adresy" />
              <FieldGrid>
                <Field id="sStreet" wide label="Ulice a číslo" autoComplete="address-line1" value={str("street")} onChange={f.set("street")} />
                <Field id="sZip" label="PSČ" autoComplete="postal-code" inputMode="numeric" value={str("zip")} onChange={f.set("zip")} />
                <Field id="sCity" label="Město" autoComplete="address-level2" value={str("city")} onChange={f.set("city")} />
              </FieldGrid>
              <label className={ui.chk}>
                <input type="checkbox" checked={!!f.v.company} onChange={f.set("company")} />
                <i />
                Chci faktury na firmu (příspěvek od zaměstnavatele, FKSP)
              </label>
              {f.v.company && (
                <FieldGrid>
                  <Field id="sIco" label="IČO" inputMode="numeric" value={str("ico")} onChange={f.set("ico")} />
                  <Field id="sCo" label="Název firmy" autoComplete="organization" value={str("companyName")} onChange={f.set("companyName")} />
                </FieldGrid>
              )}
              {err.p && <p className={ui.formErr}>{err.p}</p>}
              <div className={cx(ui.row, ui.rowStart)}>
                <button type="submit" className={cx(ui.btn, ui.btnK)} disabled={saving}>
                  Uložit změny
                </button>
                <span className={cx(ui.saved, saved === "p" && ui.savedOn)} aria-live="polite">
                  {saved === "p" ? "uloženo ✓" : ""}
                </span>
              </div>
            </form>
          </section>
          <section className={ui.blk}>
            <SectionHead n={2} title="Heslo" />
            <form
              noValidate
              onSubmit={(e) => {
                e.preventDefault()
                changePassword()
              }}
            >
              <Field id="sOld" type="password" label="Současné heslo" autoComplete="current-password" value={pw.v.old} onChange={pw.set("old")} invalid={pw.err.old} shake={pw.shake} error="Zadej současné heslo." />
              <Field
                id="sNew"
                type="password"
                label="Nové heslo"
                autoComplete="new-password"
                value={pw.v.next}
                onChange={pw.set("next")}
                invalid={pw.err.next}
                shake={pw.shake}
                error="Aspoň 8 znaků a číslo."
                below={<Meter value={pw.v.next} />}
              />
              {err.w && <p className={ui.formErr}>{err.w}</p>}
              <div className={cx(ui.row, ui.rowStart)}>
                <button type="submit" className={ui.btn} disabled={saving || (!pw.v.next && !pw.v.old)}>
                  Změnit heslo
                </button>
                <span className={cx(ui.saved, saved === "w" && ui.savedOn)} aria-live="polite">
                  {saved === "w" ? "změněno ✓" : ""}
                </span>
              </div>
            </form>
          </section>
        </div>
        <div>
          <section className={ui.blk}>
            <SectionHead n={3} title="Avatar" />
            <div className={s.avs}>
              {AVATARS.map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={p.avatar === k}
                  aria-label={k === "ini" ? "Iniciály" : `Avatar ${k}`}
                  className={k === "ini" ? s.yi : undefined}
                  onClick={() => p.setAvatar(k)}
                >
                  <AvatarFace avatar={k} name={name} photoUrl={null} />
                </button>
              ))}
              {user.photoUrl && (
                <button type="button" aria-pressed={p.avatar === "photo"} aria-label="Moje fotka" onClick={() => p.setAvatar("photo")}>
                  <AvatarFace avatar="photo" name={name} photoUrl={user.photoUrl} />
                </button>
              )}
              <button type="button" className={cx(ui.btn, ui.btnSm)} onClick={() => file.current?.click()}>
                Nahrát fotku
              </button>
              <input
                ref={file}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const x = e.target.files?.[0]
                  if (x) p.uploadPhoto(x)
                  e.target.value = ""
                }}
              />
            </div>
          </section>
          <section className={ui.blk}>
            <SectionHead n={4} title="Upozornění" />
            {NOTIF.map(([k, t, d]) => (
              <Switch key={k} title={t} desc={d} checked={a.notif[k]} onChange={(v) => a.setNotif(k, v)} />
            ))}
          </section>
          <section className={ui.blk}>
            <SectionHead n={5} title="Data a účet" />
            <div className={s.data}>
              <button type="button" className={ui.btn} onClick={() => p.download("Export dat účtu", "export")}>
                Stáhnout moje data
              </button>
              <button type="button" className={ui.btn} onClick={p.logout}>
                Odhlásit se
              </button>
            </div>
            <div className={s.danger}>
              <b>Smazat účet</b>
              <p>Smažeme účet, děti i historii plateb. Doklady musíme ze zákona držet 10 let — ty zůstanou jen v účetnictví.</p>
              {del ? (
                <div className={s.confirm}>
                  <button type="button" className={cx(ui.btn, s.delBtn)} onClick={deleteNow} disabled={saving}>
                    {saving ? "Mažu…" : "Opravdu smazat"}
                  </button>
                  <button type="button" className={ui.lnk} onClick={() => setDel(false)}>
                    Nechat být
                  </button>
                </div>
              ) : (
                <button type="button" className={cx(ui.lnk, ui.red)} onClick={() => setDel(true)}>
                  Chci smazat účet
                </button>
              )}
              {err.del && (
                <p className={ui.formErr} style={{ marginTop: 12 }}>
                  {err.del}
                </p>
              )}
            </div>
          </section>
        </div>
      </div>
    </>
  )
}
