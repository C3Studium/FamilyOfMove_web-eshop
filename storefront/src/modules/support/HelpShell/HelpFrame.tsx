"use client"

import { PRELOAD_ATTR } from "@c3studium/valecms/motion"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import type { CopyBlock } from "@lib/util/site-copy"
import { withoutCountry } from "@lib/util/shop-path"
import { usePathname, useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState, useTransition, type ReactNode } from "react"

import { helpPageOf, helpTabOf, type HelpTab } from "../tabs"
import HelpNav from "./HelpNav"
import s from "./style.module.scss"

/*
 * Klientská půlka rámu nápovědy: lišta záložek + obsah, který při přepnutí
 * odjede a nový přijede — stejně jako sekce účtu (`FomAccount/Shell`:
 * `<div key={sekce} className={s.view}>` s `vin`), jen s odjezdem navíc.
 *
 * Odkaz na jinou stránku nápovědy (lišta, dlaždice témat, drobečky, odkazy
 * v textu) se chytí ve fázi zachytávání na `window` — dřív než závoj mezi
 * stránkami (`motion/AppPageVeil`, poslouchá na `document`) a dřív než
 * `next/link`; oba se vzdají, když najdou `defaultPrevented`. Pak:
 *   1. lišta hned ukáže cílovou záložku, obsah odjíždí (`vout`),
 *   2. stránka plynule dojede nahoru (Lenis), kotva (`#napis-nam`) ne,
 *   3. teprve potom `router.push` — nová routa se vykreslí na serveru jako
 *      dřív, tady se jen vymění obsah pod lištou a přijede (`vin`).
 * Odrolování nahoru po změně cesty dělá dál `ScrollResetOnRoute` — stránka
 * už nahoře je, takže neskočí. Zpět/vpřed jde bez odjezdu, jen s příjezdem.
 */

/** ms — odjezd obsahu (`vout` ve style.module.scss). */
const OUT_MS = 300
/** ms — nejdéle čekání na dojezd nahoru, pak se pokračuje tak jako tak. */
const SCROLL_MAX_MS = 900
/** ms — pojistka: když nová cesta nedorazí, obsah se vrátí. */
const GIVE_UP_MS = 10000

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path)
const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

/** Editační plocha Studia (jako v `AppPageVeil`) — tam se odkazy nechávají být. */
const inStudio = () => {
  const html = document.documentElement
  if (html.hasAttribute("data-valecms-studio") || window.location.pathname.startsWith("/studio")) return true
  try {
    if (window.self === window.top) return false
    const parent = window.parent.location.pathname
    return parent.startsWith("/studio") && !parent.startsWith("/studio/preview")
  } catch {
    return false
  }
}

/** Plynule nahoru; splní se, až stránka dojede (nebo po `SCROLL_MAX_MS`). */
const scrollToTop = () =>
  new Promise<void>((resolve) => {
    if (window.scrollY < 2) return resolve()
    scrollWithLenis(0, { duration: 0.8 })
    const start = performance.now()
    const tick = () => {
      if (window.scrollY < 2 || performance.now() - start > SCROLL_MAX_MS) resolve()
      else window.requestAnimationFrame(tick)
    }
    window.requestAnimationFrame(tick)
  })

export default function HelpFrame({ block, children }: { block: CopyBlock | null; children: ReactNode }) {
  const router = useRouter()
  const pathname = usePathname() ?? "/podpora"
  const here = helpTabOf(withoutCountry(pathname)) ?? "podpora"
  const [, startTransition] = useTransition()

  /** Cílová záložka během odjezdu (lišta ji ukáže hned, ne až po načtení). */
  const [pending, setPending] = useState<HelpTab | null>(null)
  const busy = useRef(false)

  // Nová cesta dorazila (i zpět/vpřed) — obsah pod novým klíčem přijede sám.
  useEffect(() => {
    busy.current = false
    setPending(null)
  }, [pathname])

  // Pojistka: navigace se nepovedla (přesměrování zpět, chyba) — vrátit obsah.
  useEffect(() => {
    if (!pending) return
    const timer = window.setTimeout(() => {
      busy.current = false
      setPending(null)
    }, GIVE_UP_MS)
    return () => window.clearTimeout(timer)
  }, [pending])

  const go = useCallback(
    (href: string, to: HelpTab) => {
      busy.current = true
      setPending(to)
      try {
        router.prefetch(href)
      } catch {
        /* prefetch je jen zrychlení */
      }
      const toAnchor = href.includes("#")
      void Promise.all([wait(OUT_MS), toAnchor ? null : scrollToTop()]).then(() => {
        startTransition(() => router.push(href))
      })
    },
    [router]
  )

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const a = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null
      if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return
      const href = a.getAttribute("href")
      if (!href || !href.startsWith("/") || href.startsWith("//")) return
      const path = href.split("#")[0].split("?")[0]
      // Stejná cesta (jen dotaz nebo kotva) — to zařídí odkaz sám.
      if (trimSlash(path) === trimSlash(window.location.pathname)) return
      const to = helpTabOf(withoutCountry(path))
      if (!to) return
      if (document.documentElement.hasAttribute(PRELOAD_ATTR) || inStudio()) return
      event.preventDefault()
      // Během odjezdu se další klik polyká — dvě navigace naráz by se přepraly.
      if (busy.current) return
      go(href, to)
    }
    window.addEventListener("click", onClick, true)
    return () => window.removeEventListener("click", onClick, true)
  }, [go])

  return (
    <div className={s.page} data-fom-page={helpPageOf(here)}>
      <HelpNav current={pending ?? here} block={block} />
      <div key={pathname} className={s.view} data-leaving={pending ? "" : undefined}>
        {children}
      </div>
    </div>
  )
}
