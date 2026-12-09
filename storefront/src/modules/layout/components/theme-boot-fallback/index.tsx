"use client"

import { useLayoutEffect } from "react"

import { bootTheme } from "@lib/util/theme"

/**
 * Pojistka vzhledu, když neproběhl vložený `THEME_BOOT_JS` z kořenového layoutu.
 *
 * `notFound()` ve stránce uvnitř skupiny (článek, výrobek…) pošle Next.js jako
 * prázdnou „error shell" (`<html id="__next_error__">`, stav 404) a celý
 * dokument pak vykreslí až prohlížeč. Vložené skripty se tak nespustí —
 * stránka nenalezena v tmavém vzhledu vyšla světlá (9. 12. 2026). Tady se
 * `data-theme` dopíše před prvním vykreslením; běžné stránky ho už mají,
 * takže se nic nestane.
 */
export default function ThemeBootFallback() {
  useLayoutEffect(() => {
    if (!document.documentElement.dataset.theme) bootTheme()
  }, [])

  return null
}
