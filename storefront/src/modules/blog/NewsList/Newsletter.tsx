"use client"

import { useParams } from "next/navigation"
import { useState } from "react"

import { subscribeToNewsletter } from "@lib/data/newsletter"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { paragraphs } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { ed, item, title } from "../shared/edit"
import s from "./style.module.scss"

/**
 * „Aktuality e-mailem" pod výpisem (prototyp `.news`).
 *
 * Skutečný formulář: `subscribeToNewsletter` (POST /store/newsletter, double
 * opt-in — adresa čeká na potvrzení z e-mailu), stejně jako v patičce.
 * Věta o zpracování a odkaz na Zásady zůstávají u formuláře v kódu (čl. 13
 * GDPR), text věty je v bloku.
 */
export default function Newsletter({ block }: { block?: CopyBlock }) {
  useEditRerender()
  // adresy jsou bez /cz (obchod jen pro Česko), země je jen v parametru trasy
  const countryCode = useParams<{ countryCode?: string }>()?.countryCode ?? "cz"
  const [status, setStatus] = useState<"idle" | "busy" | "done" | "error">("idle")

  const head = title(block, "Aktuality e-mailem")
  const sub = paragraphs(block)[0]?.trim() || "Tábory, akce a nové články — jednou za měsíc."
  const placeholder = item(block, "placeholder", "tvůj@email.cz")
  const btn = item(block, "tlacitko", "Odebírat")
  const done = item(block, "odeslano", "Hotovo ✓ Potvrď odběr v e-mailu, který ti právě přišel.")
  const fail = item(block, "chyba", "Nepovedlo se to uložit, zkus to prosím znovu.")
  const consent = item(
    block,
    "souhlas",
    "Odesláním souhlasíš s tím, že tvůj e-mail použijeme jen pro zasílání novinek. Odběr ještě potvrdíš kliknutím v e-mailu."
  )

  const submit = async (formData: FormData) => {
    const email = String(formData.get("email") ?? "").trim()
    if (!email) return
    setStatus("busy")
    const result = await subscribeToNewsletter({ email, countryCode })
    setStatus(result.ok ? "done" : "error")
  }

  return (
    <section className={s.news} aria-labelledby="fom-news-nl">
      <div className={s.nl}>
        <b id="fom-news-nl" {...head.attrs}>
          {head.text}
        </b>
        <span {...(paragraphs(block)[0] ? ed(block, "body") : {})}>{sub}</span>
      </div>
      {status === "done" ? (
        <p className={s.nfDone} role="status" {...done.attrs}>
          {done.text}
        </p>
      ) : (
        <form className={s.nf} action={submit}>
          <input
            type="email"
            name="email"
            required
            autoComplete="email"
            placeholder={placeholder.text}
            aria-label={head.text}
            disabled={status === "busy"}
          />
          <button type="submit" disabled={status === "busy"} {...btn.attrs}>
            {btn.text}
          </button>
        </form>
      )}
      <p className={s.nlNote}>
        {status === "error" ? (
          <span role="alert" className={s.nlErr} {...fail.attrs}>
            {fail.text}{" "}
          </span>
        ) : null}
        <span {...consent.attrs}>{consent.text}</span> Jak s ním zacházíme, popisují{" "}
        <LocalizedClientLink href="/ochrana-osobnich-udaju#novinky-e-mailem">
          Zásady ochrany osobních údajů
        </LocalizedClientLink>
        .
      </p>
    </section>
  )
}
