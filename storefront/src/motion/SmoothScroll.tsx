"use client"

import Lenis from "lenis"
import { useEffect } from "react"

import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { useCoarsePointer } from "@lib/hooks/use-coarse-pointer"
import { withoutCountry } from "@lib/util/shop-path"

import { tick as clock } from "./ticker"

/** Stránky, kde se po obnovení vrací na původní místo (e-shop, účet, nákup). */
export const KEEP_SCROLL = /^\/(store|products|categories|collections|cart|checkout|account|order|results|search|payment)(\/|$)/

/** Zůstat po načtení, kde člověk byl? (e-shop, účet, nákup, nebo kotva #…) */
export const keepScrollOnLoad = () =>
  KEEP_SCROLL.test(withoutCountry(location.pathname)) || !!location.hash

/**
 * Obnovení stránky (F5) začne nahoře — web má úvodní oponu a předávky sekcí,
 * které dávají smysl jen od začátku (klient 4. 12. 2026). Výjimky: e-shop
 * a účet (tam se hodí zůstat, kde člověk byl) a adresa s kotvou (#…).
 * Jen při prvním načtení; přechody uvnitř webu řeší PageTransition.
 */
function useTopOnLoad() {
  useEffect(() => {
    const keep = keepScrollOnLoad()
    history.scrollRestoration = keep ? "auto" : "manual"
    if (keep) return undefined
    const top = () => {
      window.scrollTo(0, 0)
      const lenis = (window as unknown as { lenisInstance?: Lenis }).lenisInstance
      lenis?.scrollTo(0, { immediate: true, force: true })
    }
    top()
    // pozdní obnova prohlížeče / načtení obrázků po hydrataci
    const raf = requestAnimationFrame(top)
    window.addEventListener("load", top, { once: true })
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener("load", top)
    }
  }, [])
}

/**
 * Plynulý scroll (Lenis) pro celý web (klient 3. 12. 2026: „animace musí být
 * plynulé, web bez Lenisu je trhaný").
 *
 * - Jen kolečko / touchpad. Na dotyku (`useCoarsePointer`) se nestartuje —
 *   prst má nativní setrvačnost a lišta Safari s Lenisem zlobí.
 * - Smyčka běží ve snímku framer-motion (`frame.update`), ne ve vlastním
 *   `requestAnimationFrame`: Lenis posune stránku a `useScroll` /
 *   `useTransform` (předávky sekcí, scéna) to přečtou v tomtéž snímku.
 *   Dvě nezávislé smyčky by se o snímek míjely — přesně to cukání.
 * - Instance je na `window.lenisInstance` (viz `lib/helpers/lenis`); opona,
 *   preloader, zámek posunu i kotvy ji tam najdou.
 * - Okna s vlastním posunem (košík, hledání, FAQ…) zamykají stránku přes
 *   `useScrollLock`, který Lenis zastaví. Pro jistotu `allowNestedScroll`:
 *   kolečko nad prvkem, který sám scrolluje, nechá Lenis být.
 * - Kotvy si web řeší sám (`scrollWithLenis`), proto `anchors: false`.
 */
export default function SmoothScroll() {
  const reduced = useSiteReducedMotion()
  const touch = useCoarsePointer()
  useTopOnLoad()

  useEffect(() => {
    if (reduced || touch) return undefined

    const lenis = new Lenis({
      autoRaf: false,
      // Pomalejší, klouzavější scroll (klient 3. 12. 2026: „zpomalit scroll"),
      // 4. 12. 2026 o kus vráceno — testeři: „stránka se táhne". Pořád klouže,
      // ale krok kolečka je blíž běžnému.
      lerp: 0.085,
      smoothWheel: true,
      wheelMultiplier: 0.86,
      allowNestedScroll: true,
      anchors: false,
      // Lenis 1.3 sám vypne plynulý posun při systémovém „omezit animace" (výchozí true).
      // Web tu volbu ignoruje (MotionPreferenceProvider, rozhodnutí klienta) — bez
      // tohohle na PC s vypnutými animačními efekty Windows Lenis „chyběl" (13. 12. 2026).
      respectReducedMotion: false,
    })
    const w = window as unknown as { lenisInstance?: Lenis }
    w.lenisInstance = lenis

    /* Pruh „smooth" společných hodin (motion/ticker) — pořád ve snímku framer-motion,
       ale spí, když stránka stojí (dřív smyčka běžela navždy, 144× za vteřinu).
       Budí ho kolečko, klávesy, tah, nativní scroll i každé `lenis.scrollTo`. */
    /* Lenis tlumí podle času od svého posledního snímku (`time - this.time`). Pruh
       mezi gesty spí, takže první snímek po probuzení by viděl mezeru několika
       vteřin a tlumení doběhlo v jediném snímku — kolečko skočilo rovnou na cíl
       a plynulý posun zmizel (naměřeno 13. 12. 2026: 0 → 344 px v jednom snímku).
       Po pauze se hodiny Lenisu posunou tak, aby viděl jeden běžný snímek. */
    const lc = lenis as unknown as { time?: number }
    let last = 0
    const loop = clock(
      (now) => {
        if (now - last > 50) lc.time = now - 1000 / 60
        last = now
        lenis.raf(now)
        return lenis.isScrolling === "smooth" || Math.abs(lenis.targetScroll - lenis.animatedScroll) > 0.5
      },
      // first: na začátku snímku, než kdokoli zapíše styl (zápis scrollu pak nic nepřepočítává)
      { lane: "smooth", first: true }
    )
    const wake = () => loop.wake()
    const scrollTo = lenis.scrollTo.bind(lenis)
    lenis.scrollTo = ((...args: Parameters<Lenis["scrollTo"]>) => {
      wake()
      return scrollTo(...args)
    }) as Lenis["scrollTo"]
    const events = ["wheel", "keydown", "pointerdown", "touchstart", "scroll"] as const
    events.forEach((type) => window.addEventListener(type, wake, { passive: true, capture: true }))
    lenis.on("scroll", wake)

    return () => {
      loop.stop()
      events.forEach((type) => window.removeEventListener(type, wake, { capture: true }))
      if (w.lenisInstance === lenis) delete w.lenisInstance
      lenis.destroy()
    }
  }, [reduced, touch])

  return null
}
