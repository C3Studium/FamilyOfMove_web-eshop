/**
 * Světlý / tmavý vzhled webu (prototyp fom-product-page `site-header/themeBoot`).
 *
 * Volba návštěvníka (`light` | `dark` | `system`) leží v localStorage pod
 * `fom-theme`. Na `<html>` se píše `data-theme` (výsledný vzhled) a
 * `data-theme-pref` (volba). Barvy přepíná `globals.scss` přes
 * `html[data-theme="dark"]` — mění jen základní `--fom-*-rgb` tokeny, takže
 * se přebarví všechno, co je stavěné z `var(--fom-…)`.
 *
 * `THEME_BOOT_JS` patří do layoutu jako vložený skript před prvním
 * vykreslením — jinak by tmavý web na okamžik problikl světle.
 */

export type ThemePref = "light" | "dark" | "system"

export const THEME_KEY = "fom-theme"

export const THEME_BOOT_JS = `try{var t=localStorage.getItem('${THEME_KEY}')||'system',d=t==='dark'||(t==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.dataset.theme=d?'dark':'light';document.documentElement.dataset.themePref=t}catch(e){document.documentElement.dataset.theme='light'}`

/** Totéž co `THEME_BOOT_JS`, pro klienta (ThemeBootFallback). */
export const bootTheme = () => {
  const html = document.documentElement
  let pref: ThemePref = "system"
  try {
    pref = (localStorage.getItem(THEME_KEY) as ThemePref) || "system"
  } catch {}
  html.dataset.theme = resolveTheme(pref)
  html.dataset.themePref = pref
}

export const resolveTheme =(pref: ThemePref): "light" | "dark" =>
  pref === "dark" ||
  (pref === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches)
    ? "dark"
    : "light"
