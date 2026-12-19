"use client"

import { useActionState, useEffect, useRef, useState } from "react"
import type { HttpTypes } from "@medusajs/types"

import { applyPromotions, submitPromotionForm } from "@lib/data/cart"
import { EditableText, TextSlot } from "@c3studium/valecms/texts"
import { formatVoucherCode, looksLikeVoucherCode } from "@lib/util/gift-voucher-code"
import { convertToLocale } from "@lib/util/money"
import { maZlevnenePolozky } from "@lib/util/sleva"

import s from "./style.module.scss"

type Promotion = NonNullable<HttpTypes.StoreCart["promotions"]>[number]

/**
 * Slevový kód / dárkový poukaz (prototyp `.promo`). Logika je táž jako ve
 * starém `DiscountCode`: zadání přes `submitPromotionForm` (jeden slevový
 * kód — zůstane výhodnější; poukazů víc), odebrání = znovu uplatnit vše
 * kromě odebraného kódu. Uplatněné kódy jako žluté štítky s „×".
 */
export default function Promo({
  cart,
  label,
  placeholder,
  button,
  edit,
}: {
  cart: HttpTypes.StoreCart
  label: string
  placeholder: string
  button: string
  edit: {
    label: Record<string, string | undefined>
    button: Record<string, string | undefined>
  }
}) {
  const [message, formAction, pending] = useActionState(submitPromotionForm, null)
  const [removeError, setRemoveError] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)

  const promotions = cart.promotions ?? []
  const isVoucher = (p: Promotion) => !p.is_automatic && looksLikeVoucherCode(p.code)
  const hasCode = promotions.some((p) => !p.is_automatic && !isVoucher(p))
  const hasVoucher = promotions.some(isVoucher)
  const hasSale = maZlevnenePolozky((cart.items ?? []) as any[])

  /* Neprošlý kód → rámeček se zatřese (prototyp .promo.err); úspěch pole vyprázdní. */
  useEffect(() => {
    const form = formRef.current
    if (!message || !form) return
    if (message.druh !== "chyba") {
      form.reset()
      return
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    form.animate(
      [
        { transform: "translateX(0)" },
        { transform: "translateX(-6px)" },
        { transform: "translateX(5px)" },
        { transform: "translateX(-3px)" },
        { transform: "translateX(0)" },
      ],
      { duration: 400, easing: "ease-out" }
    )
  }, [message])

  const remove = async (code: string) => {
    setRemoveError(null)
    try {
      await applyPromotions(
        promotions
          .filter((p) => p.code !== undefined && p.code !== code)
          .map((p) => p.code!)
      )
    } catch {
      setRemoveError("Kód se nepodařilo odebrat. Zkuste to prosím znovu.")
    }
  }

  const amountOf = (p: Promotion) => {
    const method = p.application_method
    if (method?.value === undefined || method.value === null) return null
    if (method.type === "percentage") return `−${method.value} %`
    if (!method.currency_code) return null
    return `−${convertToLocale({ amount: Number(method.value), currency_code: method.currency_code })}`
  }

  const error = message?.druh === "chyba" ? message.text : removeError
  const info = message?.druh === "info" ? message.text : null

  return (
    <div className={s.promo} data-err={error ? "" : undefined}>
      <label htmlFor="fom-promo" {...edit.label}>
        {label}
      </label>

      {promotions.length > 0 && (
        <ul className={s.chips} aria-label="Uplatněné kódy">
          {promotions.map((promotion) => {
            const voucher = isVoucher(promotion)
            const amount = voucher ? null : amountOf(promotion)
            return (
              <li key={promotion.id} className={s.chip} data-testid="discount-row">
                <span data-testid="discount-code" translate="no">
                  {voucher
                    ? `Poukaz ${formatVoucherCode(promotion.code)}`
                    : `${promotion.code}${amount ? ` · ${amount}` : ""}`}
                </span>
                {!promotion.is_automatic && promotion.code && (
                  <button
                    type="button"
                    onClick={() => void remove(promotion.code!)}
                    aria-label={voucher ? "Odebrat dárkový poukaz" : "Zrušit kód"}
                    data-testid="remove-discount-button"
                  >
                    ×
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}

      <form ref={formRef} action={formAction} className={s.promoForm}>
        <input
          id="fom-promo"
          name="code"
          type="text"
          placeholder={placeholder}
          autoComplete="off"
          aria-describedby="fom-promo-hint"
          aria-invalid={error ? true : undefined}
          data-testid="discount-input"
        />
        <button type="submit" disabled={pending} data-testid="discount-apply-button" {...edit.button}>
          {button}
        </button>
      </form>

      <div id="fom-promo-hint" className={s.hint} aria-live="polite">
        {error && (
          <p className={s.hintErr} data-testid="discount-error-message">
            {error}
          </p>
        )}
        {info && <p className={s.hintOk}>{info}</p>}
        {hasCode || hasVoucher ? <EditableText id="slevy.jeden_kod" as="p" /> : null}
        {hasVoucher ? <EditableText id="slevy.poukaz" as="p" /> : null}
        {hasSale && hasCode ? <EditableText id="slevy.zlevnene" as="p" /> : null}
        <TextSlot ids={["slevy.jeden_kod", "slevy.poukaz", "slevy.zlevnene"]} />
      </div>
    </div>
  )
}
