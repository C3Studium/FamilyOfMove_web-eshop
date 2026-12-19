"use client"

import { useParams, usePathname, useRouter } from "next/navigation"
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react"

import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { useScrollLock } from "@lib/hooks/use-scroll-lock"
import { itemText } from "@lib/util/site-copy"

import About from "./About"
import { ACTIVITY_KEYS, activityFromHash, type ActivityKey } from "./activities"
import ActivityLayer from "./ActivityLayer"
import Account from "./Account"
import BottomBars from "./BottomBars"
import CartDrawer from "./CartDrawer"
import { ChromeContext, type ChromeContextValue } from "./context"
import { CART } from "./copy"
import FaqDrawer from "./FaqDrawer"
import Footer from "./Footer"
import Header from "./Header"
import Menu from "./Menu"
import Quick from "./Quick"
import Search from "./Search"
import type { ChromeData, Panel } from "./types"

import styles from "./style.module.scss"
import { shopHref, withoutCountry } from "@lib/util/shop-path"
import { anchorStopY } from "@modules/home/Scroll/chapterStop"

/** Okna, která vyjíždějí (dojezd 0,5 s); ostatní se zavírají hned. */
const LOCKING: Panel[] = ["menu", "search", "cart", "quick", "faq", "about", "activity"]

/**
 * Stav chromu (které okno je otevřené, oznámení) a jeho rozložení kolem
 * stránky: hlavička nad `children`, lišty, okna a oznámení pod nimi.
 * Port bloku „chrome" ze skriptu prototypu.
 */
export default function ChromeProvider({
  data,
  children,
}: {
  data: ChromeData
  children: ReactNode
}) {
  const router = useRouter()
  const pathname = usePathname() || "/"
  const params = useParams<{ countryCode?: string }>()
  const countryCode = typeof params?.countryCode === "string" ? params.countryCode : "cz"
  // Adresa bez kódu země (middleware) — úvod je „/"; staré „/cz" taky.
  const isHome = withoutCountry(pathname) === "/"

  const [open, setOpen] = useState<Panel | null>(null)
  /* Zrcadlo `open` pro obsluhy událostí — píšou ho jen `show` a `hide`. */
  const openRef = useRef<Panel | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)

  /* Stránka pod oknem stojí (Lenis i dotyk) — účet je jen lístek, ten ne. */
  useScrollLock(open !== null && LOCKING.includes(open))

  const hide = useCallback<ChromeContextValue["hide"]>((options = {}) => {
    if (!openRef.current) return
    openRef.current = null
    setOpen(null)
    const opener = openerRef.current
    openerRef.current = null
    if (options.focus !== false && opener?.isConnected) {
      opener.focus({ preventScroll: true })
    }
  }, [])

  const show = useCallback<ChromeContextValue["show"]>((panel, opener) => {
    if (openRef.current !== panel) {
      openerRef.current =
        opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    }
    openRef.current = panel
    setOpen(panel)
    /* Fokus do okna (hledání rovnou do pole) — jako prototyp, po 60 ms. */
    window.setTimeout(() => {
      const root = document.getElementById(`fom-${panel}`)
      const target =
        panel === "search"
          ? root?.querySelector<HTMLElement>("input")
          : root?.querySelector<HTMLElement>("button, a[href], input")
      target?.focus({ preventScroll: true })
    }, 60)
  }, [])

  const toggle = useCallback<ChromeContextValue["toggle"]>(
    (panel, opener) => (openRef.current === panel ? hide() : show(panel, opener)),
    [hide, show]
  )

  /* ── okno aktivity ─────────────────────────────────────────── */
  const [activity, setActivity] = useState<ActivityKey>("krouzky")
  const showActivity = useCallback<ChromeContextValue["showActivity"]>(
    (key, opener) => {
      setActivity(key)
      /* Z rychlého vstupu (nebo z jiné aktivity) se fokus po zavření vrací
         na původní otvírač, ne na odkaz uvnitř okna, které zmizí. */
      const keep = openRef.current === "quick" || openRef.current === "activity"
      show("activity", keep ? openerRef.current : opener)
    },
    [show]
  )

  /* Okno aktivity otevře každý prvek s `data-activity="<klíč>"` a každý odkaz
     na `#aktivita-<klíč>` (i ze Studia: `/#aktivita-tabory`) — karty, hero,
     štítky, patička, hledání, podpora, účet. Zachytávací fáze na `window`
     běží první (před závojem přechodu i Reactem), takže závoj, Next Link
     i `follow` uvidí `defaultPrevented`
     a nikam nejdou. Ctrl/⌘/prostřední tlačítko = adresa odkazu normálně.
     Řada karet po tažení klik spolkne sama — označí se `data-moved`. */
  useEffect(() => {
    const onClick = (event: globalThis.MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const target = event.target instanceof Element ? event.target : null
      const el = target?.closest<HTMLElement>('[data-activity], a[href*="#aktivita-"]')
      if (!el || el.closest("[data-moved]")) return
      const key = activityFrom(el)
      if (!key) return
      event.preventDefault()
      showActivity(key, el)
    }
    window.addEventListener("click", onClick, true)
    return () => window.removeEventListener("click", onClick, true)
  }, [showActivity])

  /* Escape zavře cokoli. Okno, které Escape spotřebuje samo (detail člena
     v „O nás"), zavolá `preventDefault()` — pak se zavře jen to vnitřní. */
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) hide()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, hide])

  /* Lístek účtu: klik mimo něj (a mimo jeho otvírače) ho zavře. */
  useEffect(() => {
    if (open !== "acc") return
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target as Element | null
      if (!target) return
      if (document.getElementById("fom-acc")?.contains(target)) return
      if (target.closest("[data-acc]")) return
      hide({ focus: false })
    }
    document.addEventListener("click", onClick)
    return () => document.removeEventListener("click", onClick)
  }, [open, hide])

  /* Jiná stránka = žádné okno. */
  const firstPath = useRef(pathname)
  useEffect(() => {
    if (firstPath.current === pathname) return
    firstPath.current = pathname
    hide({ now: true, focus: false })
  }, [pathname, hide])

  /* Adresa `…/#aktivita-tabory` (sdílený odkaz, odkaz ze Studia): okno se
     otevře a kotva z adresy zmizí. Až po zavření oken při změně stránky. */
  useEffect(() => {
    const key = activityFromHash(window.location.hash)
    if (!key) return
    history.replaceState(history.state, "", window.location.pathname + window.location.search)
    showActivity(key, null)
  }, [pathname, showActivity])

  /* Příchod na kotvu úvodu z jiné stránky („/#tym"): kapitoly se po vykreslení
     ještě přeměří, tak se doskočí víckrát — dokud do toho člověk nesáhne.
     První načtení webu řeší Preloader. */
  const anchorPath = useRef(pathname)
  useEffect(() => {
    if (anchorPath.current === pathname) return
    anchorPath.current = pathname
    const hash = window.location.hash
    if (!isHome || hash.length < 2) return
    const timers = [60, 300, 800, 1600].map((ms) => window.setTimeout(() => scrollToAnchor(hash, true), ms))
    const stop = () => timers.forEach((t) => window.clearTimeout(t))
    const signals = ["wheel", "touchstart", "keydown", "pointerdown"] as const
    signals.forEach((name) => window.addEventListener(name, stop, { passive: true, once: true }))
    return () => {
      stop()
      signals.forEach((name) => window.removeEventListener(name, stop))
    }
  }, [pathname, isHome])

  /* ── oznámení ─────────────────────────────────────────────── */
  const [toastText, setToastText] = useState("")
  const [toastOn, setToastOn] = useState(false)
  const toastTimer = useRef(0)
  const toast = useCallback((message: string) => {
    setToastText(message)
    setToastOn(true)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToastOn(false), 1800)
  }, [])
  useEffect(() => () => window.clearTimeout(toastTimer.current), [])

  /* Přidání do košíku: krátké oznámení (ne na stránce košíku). */
  const count = data.cart?.count ?? 0
  const prevCount = useRef(count)
  useEffect(() => {
    const before = prevCount.current
    prevCount.current = count
    if (count > before && !pathname.includes("/cart")) {
      toast(itemText(data.blocks.cart, "toast.pridano", CART["toast.pridano"]))
    }
  }, [count, pathname, toast, data.blocks.cart])

  /* ── odkazy ───────────────────────────────────────────────── */
  const href = useCallback(
    (path: string) => (path.startsWith("#") ? `/${path}` : shopHref(path)),
    []
  )

  const follow = useCallback<ChromeContextValue["follow"]>(
    (event: MouseEvent<HTMLAnchorElement>, path: string) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      hide({ now: true, focus: false })
      // Na úvodu je „/#tym" (patička) totéž co „#tym": Next by skočil na polohu
      // prvku, jenže ta u přišpendlené kapitoly leží ještě pod předchozí.
      const hash = path.replace(/^\/(?=#)/, "")
      if (isHome && hash.startsWith("#") && (path === hash || document.getElementById(hash.slice(1)))) {
        window.setTimeout(() => scrollToAnchor(hash), 80)
        return
      }
      if (path === "/" && isHome) {
        window.setTimeout(() => scrollWithLenis(0, { offset: 0 }), 80)
        return
      }
      router.push(href(path))
    },
    [hide, isHome, router, href]
  )

  const value = useMemo<ChromeContextValue>(
    () => ({ data, open, show, hide, toggle, activity, showActivity, toast, countryCode, isHome, href, follow }),
    [data, open, show, hide, toggle, activity, showActivity, toast, countryCode, isHome, href, follow]
  )

  return (
    <ChromeContext.Provider value={value}>
      <Header />
      {/* Cíl závoje mezi stránkami (motion/PageTransition): animuje se jen obsah.
          Kdyby se animoval celý `main`, jeho transform by se stal rámcem pro
          všechno `position: fixed` uvnitř — lišty, okna a oznámení by poskočily. */}
      <div data-fom-content="">
        {children}
        <Footer />
      </div>
      <BottomBars />
      <Menu />
      <Search />
      <Account />
      <CartDrawer />
      <Quick />
      <FaqDrawer />
      <About />
      <ActivityLayer />
      <div className={styles.toast} data-on={toastOn || undefined} role="status" aria-live="polite">
        {toastText}
      </div>
    </ChromeContext.Provider>
  )
}

function activityFrom(el: HTMLElement): ActivityKey | null {
  const key = el.dataset.activity as ActivityKey | undefined
  if (key) return ACTIVITY_KEYS.includes(key) ? key : null
  const href = el.getAttribute("href") ?? ""
  return activityFromHash(href)
}

/** Dojezd ke kotvě úvodní stránky, s odstupem pod hlavičkou. */
function scrollToAnchor(hash: string, immediate = false) {
  const el = document.getElementById(hash.slice(1))
  if (!el) return
  const margin = Number.parseFloat(getComputedStyle(el).scrollMarginTop) || 0
  const header = document.querySelector<HTMLElement>("[data-fom-header]")
  const offset = margin || header?.getBoundingClientRect().height || 0
  // Číslem, ne prvkem: od prvku si Lenis odečítá scroll-margin ještě jednou.
  const y = anchorStopY(el) ?? Math.max(0, el.getBoundingClientRect().top + window.scrollY - offset)
  scrollWithLenis(y, { offset: 0, immediate })
  history.replaceState(history.state, "", hash)
}
