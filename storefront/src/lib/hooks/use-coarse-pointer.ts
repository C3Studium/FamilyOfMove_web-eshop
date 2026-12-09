"use client"

import { useSyncExternalStore } from "react"

/** Stejná podmínka jako `@include touch` ve stylech a LenisContext: prst, ne myš. */
const QUERY = "(hover: none) and (pointer: coarse)"

const subscribe = (notify: () => void) => {
  const media = window.matchMedia(QUERY)
  media.addEventListener("change", notify)
  return () => media.removeEventListener("change", notify)
}

const read = () => window.matchMedia(QUERY).matches
const readOnServer = () => false

/**
 * Je tohle dotykové zařízení (telefon, tablet)? Na serveru `false`, v prohlížeči
 * hned z `matchMedia`.
 *
 * `useSyncExternalStore`, ne `useState(() => matchMedia…)`: tlačítko podle
 * hodnoty vykreslí jiné HTML, takže při hydrataci se musí vrátit totéž co na
 * serveru. React pak hodnotu hned opraví; nově připojené prvky ji mají rovnou.
 */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribe, read, readOnServer)
}
