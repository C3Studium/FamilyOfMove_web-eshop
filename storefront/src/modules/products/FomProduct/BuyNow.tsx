"use client"

import { getBuyNowEligibility, startExpressBuyNow } from "@lib/data/express-cart"
import { useRouter } from "next/navigation"
import { useEffect, useState } from "react"

/**
 * „Koupit hned" (prototyp `.buynow`) — rychlý nákup bez košíku, logika
 * z `BuyNowButton`: přihlášený zákazník s uloženou adresou skočí rovnou na
 * platbu rychlé pokladny. Ostatním se tlačítko neukáže (prototypová nabídka
 * „přihlas se / pokračuj jako host" obchod nemá — rychlá pokladna potřebuje
 * uloženou adresu).
 *
 * Host (nebo bez uložené adresy) dostane totéž tlačítko jako v prototypu:
 * kus přidá do košíku (`onGuest` = Do košíku) a pošle rovnou do pokladny.
 */
export default function BuyNow({
  variantId,
  quantity,
  countryCode,
  handle,
  initialEligible,
  disabled,
  onMissingVariant,
  className,
  errorClassName,
  label,
  sub,
  guestSub,
  onGuest,
}: {
  variantId?: string
  quantity: number
  countryCode: string
  handle?: string | null
  initialEligible: boolean
  disabled: boolean
  onMissingVariant: () => void
  className: string
  errorClassName: string
  label: string
  sub: string
  /** Podtitulek pro hosta. */
  guestSub: string
  /** Přidat do košíku; true = povedlo se. */
  onGuest: () => Promise<boolean>
}) {
  const router = useRouter()
  const [eligible, setEligible] = useState(initialEligible)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (initialEligible) return
    let cancelled = false
    getBuyNowEligibility()
      .then((ok) => {
        if (!cancelled && ok) setEligible(true)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [initialEligible])

  const start = async () => {
    if (!eligible) {
      if (disabled || starting) return
      setStarting(true)
      setError(null)
      const ok = await onGuest().catch(() => false)
      if (ok) router.push(`/${countryCode}/checkout`)
      else setStarting(false)
      return
    }
    if (!variantId) {
      onMissingVariant()
      return
    }
    if (!handle || disabled || starting) return
    setStarting(true)
    setError(null)
    try {
      const result = await startExpressBuyNow({ countryCode, variantId, quantity })
      if (!result.success) throw new Error(result.message)
      const suffix = result.step === "selection" ? "" : `?step=${result.step}`
      router.push(`/${countryCode}/express-checkout/${handle}${suffix}`)
    } catch (startError) {
      setError(
        (startError instanceof Error && startError.message) ||
          "Rychlý nákup se teď nepodařilo spustit. Zkuste to prosím znovu."
      )
      setStarting(false)
    }
  }

  return (
    <>
      <button
        type="button"
        className={className}
        onClick={() => void start()}
        disabled={disabled || starting}
        aria-busy={starting || undefined}
        data-testid="buy-now-button"
      >
        <span>
          <b>{starting ? "Připravujeme…" : label}</b>
          <small>{eligible ? sub : guestSub}</small>
        </span>
        <svg viewBox="0 0 22 12" aria-hidden="true">
          <path d="M0 6h20M15 1l5 5-5 5" />
        </svg>
      </button>
      {error && (
        <p className={errorClassName} role="alert">
          {error}
        </p>
      )}
    </>
  )
}
