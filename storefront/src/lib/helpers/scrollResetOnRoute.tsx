"use client"

import { usePathname } from "next/navigation"
import { useEffect, useLayoutEffect, useRef } from "react"

import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import {
  jeObnoveniStranky,
  prisliJsmeZpet,
  sledujNavigaciZpet,
  zaznamenejNavigaciVAplikaci,
} from "@lib/helpers/navigace-zpet"
import { withoutCountry } from "@lib/util/shop-path"

/*
 * Každá stránka začíná nahoře.
 *
 * Next si při přechodu odroluje nahoru sám, jenže tenhle obchod jede na
 * Lenisu — a ten si drží vlastní pozici. Když se posune jen okno, Lenis ji
 * při nejbližším pohybu kolečkem vrátí zpátky, takže nová stránka naskočí
 * uprostřed. Proto se roluje přes `scrollWithLenis`, ne přes `window.scrollTo`.
 *
 * Jedno místo pro celý web místo komponenty vloupané do každé stránky zvlášť:
 * dřív to řešily `ScrollToTopOnReload` (pět stránek) a `ScrollToTopOnEnter`
 * (karta výrobku), takže o zbylých stránkách nerozhodoval záměr, ale to,
 * jestli na ně někdo tu komponentu dopsal.
 */

/*
 * Studio je aplikace ValeCMS, ne stránka obchodu — tomu do scrollu nesaháme
 * vůbec.
 *
 * Katalog tu stával jako druhá výjimka, protože si drží snímek scrollu kvůli
 * návratu od výrobku. Jenže výjimka platila na KAŽDÝ příchod do obchodu, i
 * na ten z menu: kdo si prohlédl výrobek a pak klepl na „E-shop“, spadl
 * doprostřed výpisu (nahlášeno z telefonu 10. 11. 2026). Snímek je od toho,
 * aby fungovalo Zpět — a na Zpět se teď ptáme přímo, takže obchod může
 * odrolovat nahoru jako každá jiná stránka.
 */
const VYNECHAT = [/^\/studio(?:\/|$)/]

/* Košík a pokladna začínají VŽDY nahoře (20. 11. 2026, vývojář) — i po Zpět
   a po obnovení stránky: nahoře je souhrn a první krok. Změna kroku
   pokladny mění jen dotaz v adrese, té se to netýká. */
const VZDY_NAHORU = [/^\/(?:cart|checkout)(?:\/|$)/]

/*
 * Výpis e-shopu začíná nahoře odkudkoli (19. 12. 2026, klient) — z blogu,
 * z úvodu i odjinud, odkazem i tlačítkem Zpět. Jediná výjimka je Zpět
 * z výrobku, účtu, košíku a pokladny: tam člověk nakupuje a vrací se
 * k výrobku, u kterého přestal.
 *
 * Polohu si kvůli tomu držíme sami. Prohlížeč ji vrací jen tam, kde web
 * začal na stránce s `scrollRestoration = "auto"` (viz SmoothScroll), a pod
 * zastaveným Lenisem ani tam ne.
 */
const VYPIS = /^\/(?:store|categories|collections)(?:\/|$)/
const NAKUP = /^\/(?:products|account|cart|checkout)(?:\/|$)/
const KLIC_POLOHY = "vypis:poloha"

const ulozPolohu = (cesta: string, y: number) => {
  try {
    window.sessionStorage.setItem(KLIC_POLOHY, JSON.stringify({ cesta, y }))
  } catch {
    /* bez paměti relace začne výpis nahoře */
  }
}

const ulozenaPoloha = (cesta: string): number => {
  try {
    const z = JSON.parse(window.sessionStorage.getItem(KLIC_POLOHY) ?? "null") as {
      cesta: string
      y: number
    } | null
    return z?.cesta === cesta && Number.isFinite(z.y) ? z.y : 0
  } catch {
    return 0
  }
}

/*
 * Odrolování se po příchodu ještě několikrát zopakuje.
 *
 * „Někdy když otevřu něco z e-shopu, tak se mi ukáže konec stránky a ne
 * začátek“ — hlášeno z notebooku. Příčina: stránka se po přechodu teprve
 * skládá (obrázky, dodatečně načtené bloky) a je v tu chvíli kratší než ta
 * předchozí. Prohlížeč proto scroll ořízne na její konec a když vzápětí
 * doroste, zůstane tam, kde ořez skončil.
 *
 * Opakuje se jen do chvíle, než člověk sám sáhne na kolečko, obrazovku nebo
 * klávesy — od té chvíle má přednost on. `scroll` jako signál nestačí: ten
 * vyvolá i tohle vlastní rolování.
 */
const OPAKOVANI_MS = [120, 360, 800]

export default function ScrollResetOnRoute() {
  const pathname = usePathname()
  const predchozi = useRef<string | null>(null)

  useEffect(() => sledujNavigaciZpet(), [])

  /* Poslední poloha ve výpisu. Uloží se při odchodu; posluchač končí
     v layout efektu, tedy dřív, než novou (kratší) stránku prohlížeč ořízne.
     Po Zpět/Vpřed se už nepíše — polohu tou dobou mění prohlížeč. */
  useLayoutEffect(() => {
    const cesta = withoutCountry(pathname)
    if (!VYPIS.test(cesta)) return
    let y: number | null = null
    let odchazi = false
    const zapis = () => {
      if (!odchazi) y = window.scrollY
    }
    const odchod = () => {
      odchazi = true
    }
    window.addEventListener("scroll", zapis, { passive: true })
    window.addEventListener("popstate", odchod)
    return () => {
      window.removeEventListener("scroll", zapis)
      window.removeEventListener("popstate", odchod)
      if (y !== null) ulozPolohu(cesta, y)
    }
  }, [pathname])

  useEffect(() => {
    const drive = predchozi.current
    predchozi.current = pathname

    // Změnil se jen dotaz v adrese (kroky pokladny, filtry) — to není nová
    // stránka a odrolovat by znamenalo vzít člověka od rozdělaného formuláře.
    if (drive === pathname) return

    if (drive !== null) zaznamenejNavigaciVAplikaci()

    /* Obnovená stránka zůstává, kde byla (13. 11. 2026) — obchod si polohu
       vrací sám (`Shop/index.tsx`), jinde ji vrací prohlížeč. Odrolování
       nahoru ji dřív při každém F5 zahodilo. */
    const cestaBezZeme = withoutCountry(pathname)
    const vzdyNahoru = VZDY_NAHORU.some((cesta) => cesta.test(cestaBezZeme))
    const vypis = VYPIS.test(cestaBezZeme)

    if (drive === null && jeObnoveniStranky() && !vzdyNahoru) return

    // Kotva má přednost: odkaz na `#recenze` má skočit na recenze.
    if (window.location.hash) return

    if (VYNECHAT.some((cesta) => cesta.test(pathname))) return

    /* Zpět vrací člověka tam, kde byl — ne na začátek stránky. */
    const zpet = prisliJsmeZpet()
    if (zpet && !vzdyNahoru && !vypis) return

    const cil =
      zpet && vypis && drive !== null && NAKUP.test(withoutCountry(drive))
        ? ulozenaPoloha(cestaBezZeme)
        : 0
    /* `force`: stránka se mění pod závojem a ten drží Lenis zastavený —
       bez něj se posun tiše zahodil a výpis naskočil, kde skončil blog. */
    const naMisto = () => scrollWithLenis(cil, { immediate: true, force: true })

    /*
     * Dvakrát hned: obnova scrollu z historie umí přijít až po připojení
     * efektu a jediné odrolování by přebila. Dvakrát totéž za sebou nic nestojí.
     */
    naMisto()
    const snimek = window.requestAnimationFrame(naMisto)

    let saheNaTo = false
    const prestat = () => {
      saheNaTo = true
    }
    const signaly = ["wheel", "touchstart", "keydown", "pointerdown"] as const
    for (const signal of signaly) {
      window.addEventListener(signal, prestat, { passive: true, once: true })
    }

    const casovace = OPAKOVANI_MS.map((za) =>
      window.setTimeout(() => {
        if (saheNaTo || Math.abs(window.scrollY - cil) < 2) return
        naMisto()
      }, za)
    )

    return () => {
      window.cancelAnimationFrame(snimek)
      for (const casovac of casovace) window.clearTimeout(casovac)
      for (const signal of signaly) {
        window.removeEventListener(signal, prestat)
      }
    }
  }, [pathname])

  return null
}
