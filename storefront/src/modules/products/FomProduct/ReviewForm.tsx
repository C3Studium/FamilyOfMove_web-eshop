"use client"

import { EditableText, TextSlot, useText } from "@c3studium/valecms/texts"
import { addProductReview } from "@lib/client/reviews"
import { retrieveCustomer } from "@lib/data/customer"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { itemText, type CopyBlock } from "@lib/util/site-copy"
import type { HttpTypes } from "@medusajs/types"
import { editableItem } from "@modules/common/components/cms-text"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useEffect, useId, useState } from "react"

import s from "./extras.module.scss"

/**
 * Pozvánka k recenzi na stránce výrobku FoM (klient 17. 12. 2026 — dřív
 * sdílený `product-reviews/form`, na téhle stránce bez stylu).
 *
 * Nahoře nadpis a vpravo tlačítka (Přihlásit se / Vytvořit účet, nebo
 * Napsat recenzi), pod tím jedna věta. Pravidla recenzí (§ 5 ZOS — kdo smí
 * psát, co znamená štítek, jak se schvaluje) zůstávají na stránce, jen
 * schovaná pod „Jak recenze ověřujeme". Logika odeslání stejná jako dřív.
 */
export default function ReviewForm({ productId, texts }: { productId: string; texts?: CopyBlock }) {
  useEditRerender()
  const texty = {
    "produkt.recenze_pravidla": useText("produkt.recenze_pravidla"),
    "products.product_reviews_1": useText("products.product_reviews_1"),
    "products.product_reviews_3": useText("products.product_reviews_3"),
  }
  const id = useId()
  const [customer, setCustomer] = useState<HttpTypes.StoreCustomer | null>(null)
  const [resolved, setResolved] = useState(false)
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState("")
  const [content, setContent] = useState("")
  const [rating, setRating] = useState(0)
  const [sending, setSending] = useState(false)
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    let live = true
    retrieveCustomer()
      .then((c) => live && setCustomer(c))
      .catch(() => live && setCustomer(null))
      .finally(() => live && setResolved(true))
    return () => {
      live = false
    }
  }, [])

  const t = (label: string, fallback: string, field?: "note") => itemText(texts, label, fallback, field)
  const policy = texty["produkt.recenze_pravidla"]

  const submit = async () => {
    if (!customer) return
    if (!content.trim() || !rating) {
      setStatus({ ok: false, text: texty["products.product_reviews_1"] || "Vyber hvězdy a napiš pár slov." })
      return
    }
    setSending(true)
    setStatus(null)
    try {
      await addProductReview({
        title,
        content,
        rating,
        first_name: customer.first_name || "",
        last_name: customer.last_name || "",
        product_id: productId,
      })
      setOpen(false)
      setTitle("")
      setContent("")
      setRating(0)
      setStatus({ ok: true, text: texty["products.product_reviews_3"] || "Děkujeme! Recenzi projdeme a zveřejníme." })
    } catch (error) {
      setStatus({
        ok: false,
        text: error instanceof Error ? error.message : "Recenzi se nepovedlo odeslat. Zkus to prosím za chvíli.",
      })
    } finally {
      setSending(false)
    }
  }

  const lead = !resolved
    ? "Moment, kontrolujeme přihlášení…"
    : !customer
      ? t("recenze.prihlaseni", "Recenzi může napsat přihlášený zákazník — účet založíš za chvilku.")
      : customer.first_name
        ? `${customer.first_name}, jak se ti to osvědčilo?`
        : t("recenze.text", "Ostatním to hodně pomůže při výběru.")

  return (
    <div className={s.rf} aria-busy={!resolved || undefined}>
      <div className={s.rfTop}>
        <div className={s.rfCopy}>
          <small {...editableItem(texts, "recenze.oboci")}>{t("recenze.oboci", "Přidat recenzi")}</small>
          <h3>
            <span {...editableItem(texts, "recenze.nadpis")}>{t("recenze.nadpis", "Máte to už doma?")}</span>{" "}
            <em {...editableItem(texts, "recenze.nadpis", "note")}>
              {t("recenze.nadpis", "Napište, jak se vám to líbí.", "note")}
            </em>
          </h3>
        </div>

        <div className={s.rfActions}>
          {!resolved ? (
            <i className={s.rfSkel} aria-hidden="true" />
          ) : !customer ? (
            <>
              <LocalizedClientLink href="/account" className={s.rfPrimary}>
                Přihlásit se <span aria-hidden="true">→</span>
              </LocalizedClientLink>
              <LocalizedClientLink href="/account" className={s.rfGhost}>
                Vytvořit účet
              </LocalizedClientLink>
            </>
          ) : (
            <button
              type="button"
              className={open ? s.rfGhost : s.rfPrimary}
              aria-expanded={open}
              aria-controls={`${id}-form`}
              onClick={() => setOpen((o) => !o)}
            >
              {open ? "Zavřít" : "Napsat recenzi"}
            </button>
          )}
        </div>
      </div>

      <p className={s.rfLead} {...(resolved && !customer ? editableItem(texts, "recenze.prihlaseni") : {})}>
        {lead}
      </p>

      <TextSlot id="produkt.recenze_pravidla" className={s.rfLead} />
      {status && (
        <p className={status.ok ? s.rfOk : s.rfErr} role={status.ok ? "status" : "alert"}>
          {status.text}
        </p>
      )}

      {customer && (
        <div className={s.rfPanel} data-open={open || undefined}>
          <form
            id={`${id}-form`}
            className={s.rfForm}
            inert={!open}
            noValidate
            /* Chyba zmizí, jakmile to člověk začne opravovat. */
            onInput={() => setStatus(null)}
            onSubmit={(event) => {
              event.preventDefault()
              void submit()
            }}
          >
            <fieldset className={s.rfStars}>
              <legend>Hodnocení</legend>
              <div>
                {[1, 2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    aria-label={`${n} z 5 hvězd`}
                    aria-pressed={rating === n}
                    data-on={rating >= n || undefined}
                    onClick={() => {
                      setRating(n)
                      setStatus(null)
                    }}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M12 2.5l2.9 6.2 6.6.7-5 4.5 1.4 6.6L12 17.2 6.1 20.5l1.4-6.6-5-4.5 6.6-.7z" />
                    </svg>
                  </button>
                ))}
              </div>
            </fieldset>

            <label className={s.rfField}>
              <span>Nadpis</span>
              <input
                name="title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Třeba: Nosím ho na každý trénink"
              />
            </label>

            <label className={s.rfField} data-wide>
              <span>Tvoje zkušenost</span>
              <textarea
                name="content"
                rows={4}
                value={content}
                onChange={(event) => setContent(event.target.value)}
                placeholder="Jak sedí, jak vydrží, co se ti líbí…"
              />
            </label>

            <button type="submit" className={s.rfPrimary} disabled={sending}>
              {sending ? "Odesíláme…" : "Odeslat recenzi"}
            </button>
          </form>
        </div>
      )}

      {policy && (
        <details className={s.rfPolicy}>
          <summary>Jak recenze ověřujeme</summary>
          <EditableText id="produkt.recenze_pravidla" as="p" />
        </details>
      )}
    </div>
  )
}
