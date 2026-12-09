import { maZakazku } from "@lib/util/checkout-steps"

import type { FomStep } from "@modules/checkout/FomSteps"

import type { UrlStep } from "./types"

/**
 * Kroky pokladny FoM nad starými adresami `?step=`.
 *
 *   address  → 02 Kontakt
 *   delivery → 03 Doručení
 *   brief    → 03 Doručení (jen se zakázkou v košíku: zadání zakázky)
 *   payment  → 04 Platba
 *   review   → 05 Souhrn
 *
 * Nepovinná poznámka (dřív krok `note`) je v Souhrnu jako v prototypu;
 * stará adresa `?step=note` vede na platbu. Neznámý krok = Kontakt
 * (prázdná stránka by vypadala jako porucha obchodu).
 */
export const resolveStep = (
  raw: string | null,
  items: readonly unknown[] | null | undefined
): UrlStep | "note" => {
  switch (raw) {
    case "delivery":
    case "payment":
    case "review":
    case "note":
      return raw
    case "brief":
      return maZakazku(items) ? "brief" : "delivery"
    default:
      return "address"
  }
}

export const FOM_STEP_OF: Record<UrlStep, FomStep> = {
  address: "kontakt",
  delivery: "doruceni",
  brief: "doruceni",
  payment: "platba",
  review: "souhrn",
}

/** Hotové kroky jako odkazy v pásku kroků (`FomSteps.links`). */
export const STEP_LINKS: Partial<Record<FomStep, string>> = {
  kosik: "/cart",
  kontakt: "/checkout?step=address",
  doruceni: "/checkout?step=delivery",
  platba: "/checkout?step=payment",
}

/** Po doručení: zadání zakázky, nebo rovnou platba. */
export const nextFromDelivery = (items: readonly unknown[] | null | undefined): UrlStep =>
  maZakazku(items) ? "brief" : "payment"

/** Zpět z kroku (odkaz `.back` pod formulářem). */
export const backOf = (
  step: UrlStep,
  items: readonly unknown[] | null | undefined
): { href: string; label: string } => {
  switch (step) {
    case "address":
      return { href: "/cart", label: "Zpět do košíku" }
    case "delivery":
      return { href: "/checkout?step=address", label: "Zpět na kontakt" }
    case "brief":
      return { href: "/checkout?step=delivery", label: "Zpět na doručení" }
    case "payment":
      return maZakazku(items)
        ? { href: "/checkout?step=brief", label: "Zpět na zadání" }
        : { href: "/checkout?step=delivery", label: "Zpět na doručení" }
    case "review":
      return { href: "/checkout?step=payment", label: "Zpět na platbu" }
  }
}
