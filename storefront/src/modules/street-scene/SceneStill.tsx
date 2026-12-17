"use client"

import { useEffect, useRef } from "react"

import { stillUrl } from "./stills"
import s from "./style.module.scss"

/**
 * Pouliční scéna jako hotový obrázek (viz ./stills). Žádné plátno, žádná smyčka.
 * Barvu čar vybírá jako engine: tmavý vzhled stránky nebo `data-tone="dark"` obalu.
 * Nový obrázek se vymění až po dekódování — do té doby zůstává předchozí.
 */
export default function SceneStill({
  name,
  opacity = { light: 0.295, dark: 0.315 },
  className,
  onError,
}: {
  name: string
  opacity?: { light: number; dark: number }
  className?: string
  onError?: () => void
}) {
  const ref = useRef<HTMLImageElement>(null)
  const failed = useRef(onError)
  failed.current = onError
  const { light, dark } = opacity

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const root = document.documentElement
    const toneEl = el.parentElement?.closest<HTMLElement>("[data-tone]") ?? null
    /* Patička ve světlém vzhledu obrací tmavé čáry filtrem (invert). Filtr přes
       celou plochu zbytečně zaměstnává grafiku — stačí rovnou světlé čáry. */
    const inverted = () => {
      el.style.filter = ""
      const inv = getComputedStyle(el).filter.includes("invert(1)")
      if (inv) el.style.filter = "none"
      return inv
    }
    let want = ""
    let dead = false
    let idle = 0

    const load = async (url: string) => {
      const im = new Image()
      im.decoding = "async"
      im.src = url
      await im.decode()
    }
    const sync = async () => {
      const night = root.dataset.theme === "dark"
      const tone = night || toneEl?.dataset.tone === "dark" || inverted() ? "dark" : "light"
      const url = stillUrl(name, tone)
      if (url !== want) {
        want = url
        try {
          await load(url)
        } catch {
          if (!dead && want === url) failed.current?.()
          return
        }
        if (dead || want !== url) return
        el.src = url
      }
      el.style.opacity = String(root.dataset.theme === "dark" ? dark : light)
      // Druhý tón (tmavé kapitoly úvodní stránky) jen stáhnout, nedekódovat.
      if (toneEl && !night && !idle) {
        const other = stillUrl(name, tone === "dark" ? "light" : "dark")
        idle = window.setTimeout(() => void fetch(other).catch(() => undefined), 2500)
      }
    }
    void sync()
    const mo = new MutationObserver(() => void sync())
    mo.observe(root, { attributes: true, attributeFilter: ["data-theme"] })
    if (toneEl) mo.observe(toneEl, { attributes: true, attributeFilter: ["data-tone"] })
    return () => {
      dead = true
      mo.disconnect()
      window.clearTimeout(idle)
    }
  }, [name, light, dark])

  return (
    // eslint-disable-next-line @next/next/no-img-element -- dekorace s vlastním načítáním, bez zmenšenin
    <img
      ref={ref}
      className={className ? `${s.cv} ${s.still} ${className}` : `${s.cv} ${s.still}`}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  )
}
