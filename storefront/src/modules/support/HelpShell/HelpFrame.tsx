"use client"

import { PRELOAD_ATTR } from "@c3studium/valecms/motion"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import type { CopyBlock } from "@lib/util/site-copy"
import { withoutCountry } from "@lib/util/shop-path"
import { usePathname, useRouter } from "next/navigation"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { useCallback, useEffect, useRef, useState, useTransition, type ReactNode } from "react"

import { activeHelpTab, helpPageOf, helpTabOf, type HelpTab } from "../tabs"
import HelpNav from "./HelpNav"
import HelpSkeleton from "./HelpSkeleton"
import s from "./style.module.scss"
import { useSeamlessHeight } from "./useSeamlessHeight"

/*
 * Klientská půlka rámu nápovědy: lišta záložek stojí, obsah pod ní se prolne
 * a plynule změní výšku — jako sekce účtu (`FomAccount/AnimatedLayout`).
 *
 * Odkaz na jinou stránku nápovědy (lišta, dlaždice témat, drobečky, odkazy
 * v textu) se chytí ve fázi zachytávání na `window` — dřív než závoj mezi
 * stránkami (`motion/AppPageVeil`, poslouchá na `document`) a dřív než
 * `next/link`; oba se vzdají, když najdou `defaultPrevented`. Pak:
 *   1. lišta hned ukáže cílovou záložku, obsah pohasne (`vout`) a stránka
 *      dojede nahoru (kotva `#napis-nam` ne),
 *   2. `router.push` — nová routa se vykreslí na serveru jako dřív,
 *   3. když nedorazí hned, naskočí kostra CÍLOVÉ záložky s jejím nadpisem
 *      (`HelpSkeleton`): lišta a obsah tak nikdy neukazují dvě různé stránky,
 *   4. hotový obsah se prolne přes kostru.
 * Další klik během načítání platí (poslední vyhrává), klik na současnou
 * záložku načítání zruší. Zpět/vpřed jde bez odjezdu, jen s prolnutím.
 */

/** ms — pohasnutí obsahu (`vout` ve style.module.scss). */
const OUT_MS = 160
/** ms — nejdéle čekání na dojezd nahoru, pak se pokračuje tak jako tak. */
const SCROLL_MAX_MS = 450
/** ms po `router.push`, než naskočí kostra — rychlá stránka ji neukáže. */
const GHOST_MS = 120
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

/**
 * Nahoru: z kousku stránky plynule, z hloubky skokem, až obsah pohasne (dlouhý
 * dojezd přes celý dokument by jen zdržoval).
 */
const scrollToTop = async () => {
  if (window.scrollY < 2) return
  if (window.scrollY > document.documentElement.clientHeight * 0.6) {
    await wait(OUT_MS)
    scrollWithLenis(0, { immediate: true })
    return
  }
  scrollWithLenis(0, { duration: 0.35 })
  const start = performance.now()
  await new Promise<void>((resolve) => {
    const tick = () => {
      if (window.scrollY < 2 || performance.now() - start > SCROLL_MAX_MS) resolve()
      else window.requestAnimationFrame(tick)
    }
    window.requestAnimationFrame(tick)
  })
}

/** Cíl přechodu; platí, jen dokud je adresa `from` — s novou cestou sám zhasne. */
type Pending = { from: string; to: HelpTab }

export default function HelpFrame({ block, children }: { block: CopyBlock | null; children: ReactNode }) {
  const router = useRouter()
  const pathname = usePathname() ?? "/podpora"
  const here = activeHelpTab(withoutCountry(pathname))
  const [, startTransition] = useTransition()

  const reduced = useSiteReducedMotion()

  const [pendingRaw, setPending] = useState<Pending | null>(null)
  /** Cesta, ze které se ukázala kostra; zůstává, ať ji obsah jen měkce vystřídá. */
  const [ghostFrom, setGhostFrom] = useState<string | null>(null)
  const pending = pendingRaw?.from === pathname ? pendingRaw : null
  const ghost = pending && ghostFrom === pathname ? pending.to : null
  const soft = ghostFrom !== null && ghostFrom !== pathname

  /** Pořadí přechodu — starší, který už nahradil další klik, nic nedělá. */
  const run = useRef(0)
  /** Výměnu spustil klik tady (ne Zpět) a nemíří na kotvu → výška smí plynout. */
  const ours = useRef(false)
  const box = useRef<HTMLDivElement>(null)
  useSeamlessHeight(box, ghost ? `${pathname}>${ghost}` : pathname, () => reduced || !ours.current)

  // Nová cesta dorazila (i zpět/vpřed) — obsah pod novým klíčem se prolne sám.
  useEffect(() => {
    run.current++
    ours.current = false
    setPending(null)
  }, [pathname])

  // Pojistka: navigace se nepovedla (přesměrování zpět, chyba) — vrátit obsah.
  useEffect(() => {
    if (!pendingRaw) return
    const timer = window.setTimeout(() => {
      run.current++
      setPending(null)
    }, GIVE_UP_MS)
    return () => window.clearTimeout(timer)
  }, [pendingRaw])

  const go = useCallback(
    (href: string, to: HelpTab) => {
      const id = ++run.current
      const toAnchor = href.includes("#")
      ours.current = !toAnchor
      setPending({ from: pathname, to })
      // Kostra z tohoto místa už svítí → jen vymění záložku.
      setGhostFrom((from) => (from === pathname && pendingRaw ? from : null))
      try {
        router.prefetch(href)
      } catch {
        /* prefetch je jen zrychlení */
      }
      void Promise.all([wait(OUT_MS), toAnchor ? null : scrollToTop()]).then(async () => {
        if (run.current !== id) return
        startTransition(() => router.push(href))
        await wait(GHOST_MS)
        if (run.current === id) setGhostFrom(pathname)
      })
    },
    [router, pathname, pendingRaw]
  )

  /** Klik na současnou záložku během načítání jiné: zůstat tady. */
  const stay = useCallback(
    (href: string) => {
      run.current++
      setPending(null)
      startTransition(() => router.push(href))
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
      // Odkazy v právních textech mají starý tvar `/cz/…` (přesměrování navíc).
      const clean = withoutCountry(href)
      const same = trimSlash(withoutCountry(path)) === trimSlash(withoutCountry(window.location.pathname))
      // Stejná cesta (jen dotaz nebo kotva) — to zařídí odkaz sám.
      if (same && !pending && clean === href) return
      const to = helpTabOf(withoutCountry(path))
      if (!to) return
      if (document.documentElement.hasAttribute(PRELOAD_ATTR) || inStudio()) return
      event.preventDefault()
      if (same) stay(clean)
      else go(clean, to)
    }
    window.addEventListener("click", onClick, true)
    return () => window.removeEventListener("click", onClick, true)
  }, [go, stay, pending])

  return (
    <div className={s.page} data-fom-page={helpPageOf(here)}>
      <HelpNav current={pending?.to ?? here} block={block} />
      <div ref={box}>
        {ghost ? (
          <div key={ghost} className={s.view}>
            <HelpSkeleton tab={ghost} />
          </div>
        ) : null}
        {/* Pod kostrou stránka zůstává (jen schovaná) — rozepsaný formulář se
            neztratí, když se přechod zruší nebo nepovede. */}
        <div
          key={pathname}
          className={s.view}
          hidden={ghost !== null}
          data-soft={soft || undefined}
          data-leaving={pending ? "" : undefined}
        >
          {children}
        </div>
      </div>
    </div>
  )
}
