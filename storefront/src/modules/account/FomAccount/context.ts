"use client"

/*
 * Co dostane každá stránka účtu od rodiče (`Shell`). Stránky drží jen stav
 * rozhraní (otevřený týden, rozbalená objednávka, krok průvodce) a na
 * úložiště ani API nesahají samy.
 */
import { createContext, useContext } from "react"

import type { AccountArea } from "./useArea"
import type { AccountUser, AppRoute } from "./types"

export type AccountLinks = {
  shop: string
  camps: string
  groups: string
  returns: string
  help: string
  terms: string
  privacy: string
}

export const LINKS: AccountLinks = {
  shop: "/store",
  camps: "/#aktivita-tabory",
  groups: "/#aktivity",
  returns: "/odstoupeni-od-smlouvy",
  help: "/podpora",
  terms: "/smluvni-podminky",
  privacy: "/ochrana-osobnich-udaju",
}

/** Skutečné adresy sekcí (prototyp: #prehled, #deti…). Objednávky zůstaly na /account/orders. */
export const ROUTES: Record<AppRoute, string> = {
  prehled: "/account",
  deti: "/account/deti",
  treninky: "/account/treninky",
  platby: "/account/platby",
  pojistovny: "/account/pojistovny",
  objednavky: "/account/orders",
  nastaveni: "/account/nastaveni",
}

export type Avatar = "ini" | "fom" | "ball" | "tape" | "photo"

export type AccountContext = {
  user: AccountUser
  /** Změna jména / telefonu po uložení v Nastavení (shell a hlavička). */
  setUser: (u: Partial<AccountUser>) => void
  area: AccountArea
  /** Předváděcí účet (NEXT_PUBLIC_DEMO=1, bez backendu). */
  demo: boolean
  links: AccountLinks
  toast: (kicker: string, text: string) => void
  /** Lístek přidat / upravit dítě. */
  openKid: (id?: string) => void
  /** Zaplatit předpis (karta / peněženka) → překryv → zaplaceno. */
  payCharge: (no: string, wallet?: boolean) => void
  /** Doklady (doklad, faktura, potvrzení, export dat). */
  download: (what: string, doc?: string | null) => void
  logout: () => void
  avatar: Avatar
  setAvatar: (a: Avatar) => void
  /** Nahraná fotka (data URL) — skutečný účet ji uloží do Medusy. */
  uploadPhoto: (file: File) => void
  countryCode: string
}

export const AccountCtx = createContext<AccountContext | null>(null)

export function useAccount(): AccountContext {
  const v = useContext(AccountCtx)
  if (!v) throw new Error("useAccount() mimo <Shell> účtu")
  return v
}
