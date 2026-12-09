"use client"

import { subscribeToRestock } from "@lib/data/products"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { useId, useState, type FormEvent } from "react"

import { copyOf } from "./copy"
import s from "./buy.module.scss"

/**
 * Hlídání naskladnění u vyprodaného provedení — logika z `RestockForm`
 * (`subscribeToRestock`), podoba FoM lístku. Věta se zástupcem `{kus}` se
 * v místě neupravuje (uložilo by se jméno jednoho výrobku), jen ve formuláři.
 */
export default function Restock({
  variantId,
  name,
  block,
}: {
  variantId: string
  name: string
  block?: CopyBlock
}) {
  useEditRerender()
  const { t, ed } = copyOf(block)
  const id = useId()
  const [email, setEmail] = useState("")
  const [state, setState] = useState<"idle" | "loading" | "success" | "error">("idle")

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setState("loading")
    try {
      await subscribeToRestock({ variant_id: variantId, email })
      setEmail("")
      setState("success")
    } catch {
      setState("error")
    }
  }

  const text = t(
    "text",
    "Jakmile budeme mít {kus} znovu skladem, pošleme vám jeden krátký e-mail. Nic víc."
  ).replace(/\{kus\}/g, () => name)

  return (
    <section className={s.restock} aria-labelledby={`${id}-t`} data-state={state}>
      <small {...ed("stitek")}>{t("stitek", "Právě vyprodáno")}</small>
      <b id={`${id}-t`} {...ed("nadpis")}>
        {t("nadpis", "Dej mi vědět, až bude znovu.")}
      </b>
      <p>{text}</p>
      <form onSubmit={submit}>
        <label htmlFor={`${id}-e`} className={s.srOnly}>
          Váš e-mail
        </label>
        <input
          id={`${id}-e`}
          type="email"
          required
          autoComplete="email"
          placeholder="tvuj@email.cz"
          value={email}
          disabled={state === "loading"}
          onChange={(event) => {
            setEmail(event.target.value)
            if (state !== "idle") setState("idle")
          }}
        />
        <button type="submit" disabled={state === "loading" || !email}>
          {state === "loading" ? "Ukládáme…" : t("tlacitko", "Hlídat")}
        </button>
      </form>
      {state === "success" && (
        <p className={s.restockOk} role="status">
          Hotovo. Jakmile to bude skladem, ozveme se.
        </p>
      )}
      {state === "error" && (
        <p className={s.restockErr} role="alert">
          Nepovedlo se to uložit. Zkontrolujte e-mail a zkuste to znovu.
        </p>
      )}
    </section>
  )
}
