/**
 * Délka z CSS proměnné v pixelech, i když je to výraz (`max()`, `min()`,
 * `calc()`, `vw`/`svh`).
 *
 * `parseFloat(getPropertyValue("--fom-nav"))` umí jen hodnotu typu `72px`. Od
 * 4. 12. 2026 je výška hlavičky na počítači `max(72px, min(…vw, …svh))`
 * (up() v styles/system/_scale.scss) a parseFloat z toho vrátil NaN → 0:
 * kapitoly úvodní stránky se pak zastavovaly, jako by hlavička neexistovala,
 * a nadpisy zajely pod ni. Prohlížeč výraz spočítá sám — přes neviditelnou
 * sondu s `height: var(--x)`.
 */
let probe: HTMLDivElement | null = null

export function cssLengthPx(name: string, fallback = 0): number {
  if (typeof document === "undefined") return fallback
  if (!probe || !probe.isConnected) {
    probe = document.createElement("div")
    probe.setAttribute("aria-hidden", "true")
    probe.style.cssText = "position:absolute;left:-9999px;top:0;width:0;visibility:hidden;pointer-events:none;contain:strict"
    document.body.appendChild(probe)
  }
  probe.style.height = `var(${name})`
  const h = probe.getBoundingClientRect().height
  return Number.isFinite(h) && h > 0 ? h : fallback
}
