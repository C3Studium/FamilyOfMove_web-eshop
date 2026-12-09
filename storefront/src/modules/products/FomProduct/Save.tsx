"use client"

import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { ChromeContext } from "@modules/layout/FomChrome/context"
import { useCallback, useContext, useEffect, useMemo, useState } from "react"

type WishlistItem = {
  id?: string
  product_variant_id?: string
  product_variant?: { id?: string }
}

/* Stejná událost jako `WishlistToggle` — srdíčka na stránce se drží spolu. */
const EVENT = "eshop:wishlist-updated"
const NONE: WishlistItem[] = []

const variantOf = (item: WishlistItem) => item.product_variant_id ?? item.product_variant?.id

function Heart() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 20.5s-7.5-4.4-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.8-7.5 10.2-7.5 10.2z" />
    </svg>
  )
}

/**
 * „Uložit na později" (prototyp `.save`) — oblíbené zákazníka přes
 * `/api/wishlist/items`, logika z `WishlistToggle`: optimistická změna,
 * při chybě návrat. Nepřihlášený jde na přihlášení.
 */
export default function Save({
  variantId,
  wishlistItems = NONE,
  isAuthenticated,
  className,
  label,
  onMissingVariant,
}: {
  variantId?: string
  wishlistItems?: WishlistItem[]
  isAuthenticated: boolean
  className: string
  label: string
  /** Bez zvoleného provedení není co uložit — volající ukáže, co chybí. */
  onMissingVariant: () => void
}) {
  const chrome = useContext(ChromeContext)
  const notify = (message: string) => chrome?.toast(message)
  const [items, setItems] = useState<WishlistItem[]>(wishlistItems)
  const [pending, setPending] = useState(false)

  const publish = useCallback((next: WishlistItem[]) => {
    setItems(next)
    window.dispatchEvent(new CustomEvent(EVENT, { detail: { items: next } }))
  }, [])

  useEffect(() => {
    const sync = (event: Event) => {
      const next = (event as CustomEvent<{ items?: WishlistItem[] }>).detail?.items
      if (Array.isArray(next)) setItems(next)
    }
    window.addEventListener(EVENT, sync)
    return () => window.removeEventListener(EVENT, sync)
  }, [])

  const current = useMemo(() => items.find((item) => variantOf(item) === variantId), [items, variantId])
  const saved = Boolean(current?.id)

  if (!isAuthenticated) {
    return (
      <LocalizedClientLink href="/account" className={className} aria-label={`${label} — přihlásit se`} title={label}>
        <Heart />
      </LocalizedClientLink>
    )
  }

  const toggle = async () => {
    if (!variantId) {
      onMissingVariant()
      return
    }
    const before = items
    setPending(true)
    try {
      if (saved && current?.id) {
        publish(items.filter((item) => item.id !== current.id))
        const response = await fetch(`/api/wishlist/items/${current.id}`, { method: "DELETE" })
        if (!response.ok) throw new Error("Nepovedlo se to odebrat.")
        notify("Odebráno z uložených")
      } else {
        publish([
          ...items.filter((item) => variantOf(item) !== variantId),
          { id: `optimistic-${variantId}`, product_variant_id: variantId, product_variant: { id: variantId } },
        ])
        const response = await fetch("/api/wishlist/items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ variant_id: variantId }),
        })
        const data = await response.json().catch(() => null)
        if (!response.ok || !data?.success) throw new Error(data?.message || "Nepovedlo se to uložit.")
        if (Array.isArray(data?.wishlist?.items)) publish(data.wishlist.items)
        notify("Uloženo")
      }
    } catch (error) {
      publish(before)
      notify(error instanceof Error ? error.message : "Změnu se nepovedlo uložit.")
    } finally {
      setPending(false)
    }
  }

  return (
    <button
      type="button"
      className={className}
      aria-pressed={saved}
      aria-label={label}
      title={label}
      disabled={pending}
      onClick={() => void toggle()}
    >
      <Heart />
    </button>
  )
}
