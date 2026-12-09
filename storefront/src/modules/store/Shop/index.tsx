"use client"

import { editable } from "@c3studium/valecms/edit"
import { useParams } from "next/navigation"
import { listStoreCatalogue } from "@lib/data/products"
import { jeObnoveniStranky, prisliJsmeZpet } from "@lib/helpers/navigace-zpet"
import { polohaStranky } from "@lib/hooks/use-scroll-lock"
import { getLenis } from "@lib/helpers/lenis"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import type { HttpTypes } from "@medusajs/types"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  clearShopSnapshot,
  peekShopSnapshot,
  saveShopSnapshot,
} from "./restore"
import FilterPanel, { priceScaleFor } from "./components/FilterPanel"
import ProductGrid from "./components/ProductGrid"
// import ShopHero from "./components/ShopHero"
import ShopToolbar from "./components/ShopToolbar"
import type {
  FilterChip,
  ShopCategory,
  ShopFilters,
  ShopNavCollection,
  ShopPickMode,
} from "./types"
import styles from "./style.module.scss"

type EComProps = {
  countryCode: string
  products: HttpTypes.StoreProduct[]
  categories?: ShopCategory[]
  navCollections?: ShopNavCollection[]
  totalCount?: number
  initialFilters?: Partial<ShopFilters>
  initialFilterLabel?: string
  /** id kolekce → handle, kvůli zrcadlení `?collection=` do adresy. */
  collectionHandles?: Record<string, string>
  /** Režim výběru do úpravy objednávky — viz `ShopPickMode`. */
  pick?: ShopPickMode
  /**
   * Blok `obchod.vyber` — úvod nad katalogem. Režim výběru (`pick`) má vlastní
   * úvod z úpravy objednávky a tenhle blok nečte.
   */
  block?: CopyBlock
  /**
   * Blok `obchod.katalog` — nadpis filtrů, prázdný výsledek, chyba načtení
   * a záložní texty karet. Režim výběru ho nedostává (texty z kódu).
   */
  texts?: CopyBlock
}

const PRODUCT_LIMIT = 15

/* Strop jednoho dotazu v `listStoreCatalogue`. Obnova po návratu z výrobku
   si o víc říct nemůže — nad ním se výsledek mlčky ořízne. */
const DAVKA_OBNOVY = 48

/*
 * Vrácení na uloženou pozici, až bude kam.
 *
 * Odrolovat hned po `setProducts` nestačí: v tom snímku má mřížka teprve
 * první řadu karet, dokument je krátký a prohlížeč cíl ořízne na aktuální
 * maximum. Naměřeno: uloženo 6737, skončilo to na 3617 — o dvě obrazovky
 * výš, než kde člověk klikal.
 *
 * Čeká se tedy na výšku, ne na pevný počet snímků. Strop třiceti snímků
 * (~půl vteřiny) je pojistka pro případ, že se výpis zkrátil — třeba když
 * mezitím něco vyprodala — a uložená pozice už v něm neexistuje. Pak se
 * odroluje na to, co je, což je pořád lepší než zůstat nahoře.
 *
 * A `lenis.resize()` těsně předtím: Lenis si drží vlastní hranici scrollu,
 * spočítanou při posledním přeměření. Mřížka mezitím narostla o tři řady
 * karet, ale Lenis o tom neví a cíl si ořízne podle staré hranice — proto
 * to skončilo na 3617 i ve chvíli, kdy dokument už 6737 dovoloval.
 */
const obnovPozici = (cil: number) => {
  let snimku = 0

  const zkus = () => {
    const dosah = document.documentElement.scrollHeight - window.innerHeight

    if (dosah >= cil || snimku >= 30) {
      getLenis()?.resize()
      scrollWithLenis(cil, { immediate: true })
      return
    }

    snimku += 1
    window.requestAnimationFrame(zkus)
  }

  window.requestAnimationFrame(zkus)
}
const emptyFilters: ShopFilters = {
  categoryId: "",
  collectionId: "",
  isNew: false,
  onSale: false,
  kind: "",
  priceRange: "",
  search: "",
  sort: "featured",
}

const kindLabels: Record<string, string> = {
  clearance: "Poškozené",
  bundle: "Balíčky",
  madeToOrder: "Zakázky",
}

/** Štítek aktivního cenového filtru („100–300 €", „Nad 2 500 Kč") v měně obchodu. */
const priceChipLabel = (range: string, countryCode?: string | null) => {
  const { unit } = priceScaleFor(countryCode)
  const n = (value: string) => Number(value).toLocaleString("cs-CZ")
  const open = range.match(/^(\d+)\+$/)
  if (open) return `Nad ${n(open[1])} ${unit}`
  const pair = range.match(/^(\d+)-(\d+)$/)
  if (pair) return Number(pair[1]) <= 0 ? `Do ${n(pair[2])} ${unit}` : `${n(pair[1])}–${n(pair[2])} ${unit}`
  return "Cena"
}

/**
 * Otisk serverového výpisu — co v něm je, ne jaké je to pole.
 *
 * Slouží k rozlišení „server poslal jiný výpis" od „server poslal ten samý
 * výpis znovu". To druhé se děje po každé serverové akci, protože Next po ní
 * překreslí celou routu; bez tohohle rozlišení by se mřížka pokaždé vrátila
 * na první stránku.
 */
const podpisVypisu = (
  produkty: HttpTypes.StoreProduct[],
  celkem?: number
) => (celkem ?? produkty.length) + "|" + produkty.map((p) => p.id).join(",")

export default function ECom({
  countryCode,
  products: initialProducts,
  categories = [],
  navCollections = [],
  totalCount,
  initialFilters,
  initialFilterLabel,
  collectionHandles = {},
  pick,
  block,
  texts,
}: EComProps) {
  const routeParams = useParams<{ countryCode?: string }>()
  /* Úvod katalogu se po zapnutí editace sám nepřekreslí, dokud se nic
     nenačítá — bez tohohle by anotace zůstaly prázdné. Viz hook. */
  useEditRerender()

  /*
   * Úvod nad katalogem z bloku `obchod.vyber`: obočí (`accent.0`), nadpis
   * na dva řádky (`title` + zvýrazněný `headline`) a odstavec vedle.
   * Vysvětlení řazení („Doporučené") a filtry zůstávají v kódu — popisují
   * logiku katalogu a musí s ní souhlasit slovo od slova.
   */
  /* „Právě hledáte v:" + rozsah filtru (20. 11. 2026, vývojář — „Co je právě
     k mání" nad „VŠE" četlo divně). */
  const introEyebrow = block?.accent?.[0]?.trim() || "Právě hledáte v:"
  const introTitle = block?.title?.trim() || "Vyberte si něco,"
  const introAccent = block?.headline?.trim() || "co vám zůstane."
  const introText =
    block?.bodyText?.trim() ||
    "Výrobky na běžné používání, jednotlivé kusy i malé série. Drobné odchylky nejsou vada — podle nich poznáte, že to dělal člověk."

  /* V režimu výběru jen povolené produkty. Konstantní po celý život
     komponenty (stránka mini obchodu je pokaždé nová), ale jde do závislostí
     dotazů, ať to nikdo nemusí hlídat. */
  const onlyProductIds = pick?.productIds
  const [products, setProducts] = useState(initialProducts)
  const [filters, setFilters] = useState<ShopFilters>(() => ({
    ...emptyFilters,
    ...initialFilters,
  }))
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [requestVersion, setRequestVersion] = useState(0)
  const [resultCount, setResultCount] = useState(
    totalCount ?? initialProducts.length
  )
  const [allLoaded, setAllLoaded] = useState(
    initialProducts.length >= (totalCount ?? initialProducts.length)
  )
  const [filtersOpen, setFiltersOpen] = useState(false)
  const catalogueRef = useRef<HTMLDivElement>(null)
  const initialQuery = useRef(true)
  const requestSequence = useRef(0)
  const filterTrigger = useRef<HTMLElement | null>(null)
  /**
   * Běží obnova stavu? Dokud ano, sdílený dotaz mlčí — výpis si načítá ona.
   *
   * Ne „přeskoč příští dotaz": React ve vývoji efekty spouští dvakrát, takže
   * jednorázové přeskočení se vyčerpalo na běhu, který o obnovu vůbec nešlo.
   * A ne porovnání filtrů: sdílený dotaz se v tom dvojím kole dostane ke slovu
   * dřív, než se obnovené filtry projeví ve stavu, takže by vlastní obnovu
   * považoval za cizí zásah. Obojí končilo výpisem sraženým na prvních
   * šestnáct kusů.
   */
  const restoreInFlight = useRef(false)
  /** Sáhl člověk na filtr dřív, než se obnova vrátila? Pak má přednost on. */
  const restoreCancelled = useRef(false)
  /** Obnova už běží — druhé spuštění efektu ji nemá rozjíždět znovu. */
  const restoreStarted = useRef(false)
  /** Obnovený výpis už na stránce je — serverový ho nemá čím nahradit. */
  const restored = useRef(false)
  /**
   * Co naposledy přišlo ze serveru — podle obsahu, ne podle reference pole.
   * Seed z prvního vykreslení, protože stav už je z `initialProducts` nasetý
   * v `useState` výš; efekt tedy hned po připojení nemá co dělat.
   */
  const podpisServeru = useRef(podpisVypisu(initialProducts, totalCount))
  /* Aktuální výpis pro porovnání v dotazu filtrů — efekt na něm nesmí záviset. */
  const productsRef = useRef(products)
  productsRef.current = products
  const resultCountRef = useRef(resultCount)
  resultCountRef.current = resultCount
  const filtersRef = useRef(filters)
  filtersRef.current = filters
  /**
   * Nový výpis od začátku: kdo je pod začátkem katalogu, vrátí se na něj.
   * Až PO vykreslení (dva snímky) — dřív je na stránce ještě starý, dlouhý
   * výpis a zkrácení stránky (a Safari, které posun usekne na konec) přijde
   * až potom. Lenis si napřed přeměří hranici.
   */
  const naZacatekKatalogu = useCallback(() => {
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => {
        const katalog = catalogueRef.current
        if (!katalog || katalog.getBoundingClientRect().top >= 0) return
        getLenis()?.resize()
        scrollWithLenis(katalog, { immediate: true })
      })
    )
  }, [])
  /*
   * Příchod do obchodu s jinou kategorií, kolekcí nebo hledáním PŘÍMO
   * z obchodu (nabídka E-shop v liště). Stránka má na komponentě `key` podle
   * těchto filtrů, takže se obchod připojí znovu — a protože se cesta
   * (/store) nemění, `ScrollResetOnRoute` neodroluje. Krátký nový výpis pak
   * nechal Safari useknout posun na konec: změřeno na iPhonu 19. 11. 2026
   * y 1072, začátek katalogu 1064 px nad obrazovkou, vidět jen patička.
   * Zpět a obnovení stránky si polohu vracejí samy (efekt obnovy níž).
   */
  useEffect(() => {
    if (pick || prisliJsmeZpet() || jeObnoveniStranky()) return
    naZacatekKatalogu()
    // Jen při připojení.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  /** Filtry, pro které server vykreslil minulý výpis (viz efekt níž). */
  const filtryServeru = useRef(JSON.stringify({ ...emptyFilters, ...initialFilters }))

  useEffect(() => {
    /*
     * Po obnovené návštěvě ne. Při kroku zpět router vykreslí stránku znovu
     * a `initialProducts` přijdou jako nové pole — tenhle efekt se proto
     * spustí ZNOVU, už po obnově, a přepsal jí načtený výpis zpátky na první
     * stránku: naměřeno 16 kusů místo 48, které se stihly načíst a vykreslit.
     * Serverový výpis je v tu chvíli stejně mimo — patří k filtrům z adresy,
     * ne k těm, které si člověk nastavil a které obnova právě vrátila.
     */
    if (restored.current) return

    /*
     * A stejně tak ne, když server poslal TENTÝŽ výpis znovu.
     *
     * Každá serverová akce (a přidání do košíku je serverová akce) nechá
     * Next znovu vykreslit celou routu a poslat čerstvý RSC payload. Pole
     * `initialProducts` tím pádem přijde jako nová reference, i když je
     * v něm položku po položce totéž — a tenhle efekt na to reagoval
     * přepsáním výpisu zpátky na prvních šestnáct kusů. Naměřeno v obchodě:
     * načteno 48 z 263, klik na košík u karty, a rázem zase 16 z 263.
     * To „seknutí" při přidávání do košíku nebyla animace, ale zmizelé
     * dvě třetiny mřížky.
     *
     * Rozhoduje proto OBSAH, ne reference: dokud server posílá stejná id
     * a stejný počet, není co přepisovat. Skutečná změna filtru v adrese
     * pošle jiná id a výpis se obnoví jako dřív.
     */
    const podpis = podpisVypisu(initialProducts, totalCount)
    if (podpis === podpisServeru.current) return
    podpisServeru.current = podpis

    /*
     * …a ani když server poslal přesně ZAČÁTEK toho, co už je na obrazovce
     * (19. 11. 2026, „náhodné odrolování" v obchodě na telefonech).
     *
     * Filtry jdou do adresy tiše (`replaceState`), takže první serverové
     * překreslení po změně filtru — přidání do košíku, živé obnovení po zápisu
     * v adminu, `router.refresh` — přišlo s jiným podpisem než minule a výpis
     * se zkrátil na prvních 16 kusů. Kdo měl načteno víc, tomu se stránka
     * zkrátila pod prstem a Safari posun usekl: obsah „náhodně" uskočil.
     * Rozhoduje tedy, jestli se serverový výpis shoduje se začátkem toho
     * zobrazeného — pak je zobrazený (delší) správně a zůstává.
     */
    const zobrazenyZacatek = podpisVypisu(
      productsRef.current.slice(0, initialProducts.length),
      resultCountRef.current
    )
    if (podpis === zobrazenyZacatek) return

    /*
     * Server vykreslil jiné filtry, než má člověk nastavené. Dvě různé věci:
     * - filtry od serveru se od minula NEZMĚNILY → je to překreslení se
     *   zastaralou adresou routeru (za `replaceState`), výpis k obrazovce
     *   nepatří a zůstává ten zobrazený;
     * - ZMĚNILY se → opravdový přechod (odkaz na jinou kolekci, když už
     *   v obchodě jsem) — převzít výpis i filtry, ať panel ukazuje pravdu.
     */
    const serverove = { ...emptyFilters, ...initialFilters }
    const klicServeru = JSON.stringify(serverove)
    const novyPrechod = klicServeru !== filtryServeru.current
    filtryServeru.current = klicServeru
    const ted = filtersRef.current
    const jine = (Object.keys(serverove) as (keyof ShopFilters)[]).some(
      (key) => serverove[key] !== ted[key]
    )
    if (jine && !novyPrechod) return
    if (jine) setFilters(serverove)

    setProducts(initialProducts)
    setResultCount(totalCount ?? initialProducts.length)
    setAllLoaded(
      initialProducts.length >= (totalCount ?? initialProducts.length)
    )

    /*
     * Výběr kategorie z nabídky E-shop PŘÍMO v obchodě (19. 11. 2026, majitelka:
     * „při výběru kategorie se otevře zase dole"). Cesta zůstává /store, mění
     * se jen dotaz, takže `ScrollResetOnRoute` neodroluje — a krátký nový
     * výpis nechal Safari useknout posun na konec: naměřeno na iPhonu y 1072,
     * začátek katalogu 1064 px nad obrazovkou, vidět jen patička.
     */
    if (novyPrechod) naZacatekKatalogu()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialProducts, totalCount])

  /*
   * ─── Návrat z výrobku ───────────────────────────────────────────────────
   *
   * Snímek se ukládá při kliknutí na kartu výrobku (posluchač níž) a tady se
   * spotřebuje. Načte se v JEDNOM dotazu tolik kusů, kolik jich bylo předtím
   * — čtyři kliknutí na „Načíst další" tedy neznamenají čtyři dotazy —,
   * a teprve až jsou vykreslené, vrátí se scroll. Dřív by neměl kam: stránka
   * je v tu chvíli vysoká šestnáct kusů a scroll by se ořízl na její konec.
   *
   * `restoreFilters` říká sdílenému dotazu, že tenhle filtr si obsluhuje
   * obnova — jinak by načetl první stránku a tenhle výsledek přebil.
   * `restoreCancelled` hlídá opačný směr: sáhne-li člověk na filtr dřív, než
   * se obnova vrátí, má přednost on a výsledek obnovy se zahodí.
   *
   * Bez rušení při odpojení: React ve vývoji efekt spustí, uklidí a spustí
   * znovu, takže úklid rušící rozdělaný dotaz by obnovu zabil pokaždé. Hlídá
   * to `restoreStarted` — rozjede se jednou za život komponenty.
   */
  useEffect(() => {
    /* Mini obchod úpravy snímek nečte: patří běžnému obchodu (jiné filtry,
       jiný výpis) a obnovit ho tady by ukázalo produkty mimo `allowed`. */
    if (pick || restoreStarted.current) return

    const snapshot = peekShopSnapshot()
    if (!snapshot) return

    /*
     * Snímek platí JEN pro Zpět.
     *
     * Dřív stačilo, že v paměti je — a tím se obnova pouštěla i při příchodu
     * z menu. Kdo si prohlédl výrobek a pak klepl na „E-shop“, spadl
     * doprostřed výpisu, ze kterého předtím odešel (nahlášeno z telefonu
     * 10. 11. 2026). Z menu se do obchodu vchází znovu, ne zpátky.
     */
    /* … a pro obnovení stránky (13. 11. 2026): F5 i Safari, které stránku
       na telefonu zahodilo a načítá znovu, mají vrátit filtry i polohu. */
    if (!prisliJsmeZpet() && !jeObnoveniStranky()) {
      clearShopSnapshot()
      return
    }

    restoreStarted.current = true
    restoreInFlight.current = true
    setFilters(snapshot.filters)
    setRefreshing(true)
    setLoadError(false)

    ;(async () => {
      try {
        /*
         * Po dávkách, ne jedním dotazem.
         *
         * `listStoreCatalogue` drží strop jednoho dotazu na 48 kusech a nad
         * ním mlčky ořízne. Kdo prošel čtyři stránky výpisu (64 kusů) a vrátil
         * se, dostal 48 — výpis kratší, než z jakého odešel, takže uložená
         * poloha ukazovala jinam, než na výrobek, na který klikal. Naměřeno:
         * uloženo `loaded: 64`, vráceno 48.
         */
        const nactene: HttpTypes.StoreProduct[] = []
        let celkem = 0

        while (nactene.length < snapshot.loaded) {
          const payload = await listStoreCatalogue({
            filters: snapshot.filters,
            limit: Math.min(snapshot.loaded - nactene.length, DAVKA_OBNOVY),
            offset: nactene.length,
            countryCode,
          })
          if (restoreCancelled.current) return

          celkem = payload.count
          if (!payload.products.length) break

          nactene.push(...payload.products)
          if (nactene.length >= payload.count) break
        }

        restored.current = true
        setProducts(nactene)
        setResultCount(celkem)
        setAllLoaded(nactene.length >= celkem)

        obnovPozici(snapshot.scrollY)
      } catch (error) {
        if (restoreCancelled.current) return
        console.error("Obnova stavu obchodu selhala", error)
        setLoadError(true)
      } finally {
        /* Snímek platí pro jeden návrat — a padá i když se dotaz nepovedl,
           ať se stará poloha nevrací při příští návštěvě obchodu. */
        clearShopSnapshot()
        restoreInFlight.current = false
        setRefreshing(false)
      }
    })()
    // Jen při příchodu na stránku; `countryCode` se za života komponenty nemění.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /*
   * Snímek se pořizuje v okamžiku odchodu, ne průběžně: posluchač v zachytávací
   * fázi na obalu katalogu chytí kliknutí na kteroukoli kartu výrobku dřív, než
   * router odejde. Jedno místo pro všechny odkazy v mřížce — karty by jinak
   * musely dostat callback a vědět, že nějaká paměť obchodu existuje.
   */
  useEffect(() => {
    const root = catalogueRef.current
    // Ani ho nezapisuje — návrat z výběru vede na stránku úpravy, ne sem.
    if (!root || pick) return

    /* Po kliku na výrobek už se nepřepisuje: při odchodu stránka ještě
       stihne rolovat (nová stránka začíná nahoře) a snímek by dostal nulu. */
    let odchazim = false
    const uloz = () => {
      if (odchazim || restoreInFlight.current) return
      saveShopSnapshot({
        filters,
        loaded: products.length,
        /* Pod zámkem okna (menu, hledání) hlásí scrollY nulu. */
        scrollY: polohaStranky(),
      })
    }

    const handleClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target?.closest?.("a[href*='/products/']")) return
      uloz()
      odchazim = true
    }

    /* Průběžně (po snímcích) a při odchodu ze stránky — obnovení stránky
       nedá vědět předem, takže snímek musí být hotový pořád. */
    /* Až když se posun zastaví (200 ms), ne v každém snímku: zápis do
       sessionStorage je synchronní a na slabších telefonech ho bylo cítit
       přímo v plynulosti posunu (19. 11. 2026). */
    let casovac = 0
    const priScrollu = () => {
      window.clearTimeout(casovac)
      casovac = window.setTimeout(uloz, 200)
    }

    root.addEventListener("click", handleClick, true)
    window.addEventListener("scroll", priScrollu, { passive: true })
    window.addEventListener("pagehide", uloz)
    return () => {
      root.removeEventListener("click", handleClick, true)
      window.removeEventListener("scroll", priScrollu)
      window.clearTimeout(casovac)
      window.removeEventListener("pagehide", uloz)
    }
  }, [filters, products.length, pick])

  /*
   * Od téhle chvíle platí volba člověka, ne uložený snímek. Sedí to na
   * `updateFilters`/`resetFilters`, protože tudy vede KAŽDÝ zásah do filtrů —
   * panel, štítky i řazení a hledání v liště. Doběhne-li obnova až po nich,
   * výsledek se zahodí místo aby jejich volbu přepsal.
   */
  const cancelRestore = useCallback(() => {
    restoreInFlight.current = false
    restoreCancelled.current = true
  }, [])

  const updateFilters = useCallback(
    (patch: Partial<ShopFilters>) => {
      cancelRestore()
      /* Klik, který filtr nemění (znovu „Všechno"), nemá nic spustit —
         ani dotaz, ani posun stránky. */
      setFilters((current) => {
        const next = { ...current, ...patch }
        const stejne = (Object.keys(next) as (keyof ShopFilters)[]).every(
          (key) => next[key] === current[key]
        )
        return stejne ? current : next
      })
    },
    [cancelRestore]
  )

  const resetFilters = useCallback(() => {
    cancelRestore()
    setFilters(emptyFilters)
  }, [cancelRestore])

  /*
   * Filtry do adresy (13. 11. 2026). Drželi jsme je jen ve stavu, takže
   * obnovení stránky na telefonu (Safari ji zahazuje často) je smazalo
   * a člověk začínal od „Všechno". Tiše přes `replaceState`, bez navigace
   * a bez záznamu v historii — stránka obchodu (page.tsx) si je při načtení
   * přečte a předá jako `initialFilters`. V režimu výběru (mini obchod
   * v úpravě objednávky) se adresa nemění.
   */
  useEffect(() => {
    if (pick) return
    const params = new URLSearchParams(window.location.search)
    const set = (key: string, value: string | null) => {
      if (value) params.set(key, value)
      else params.delete(key)
    }
    const category = (categories as Array<{ id: string; handle?: string | null }>).find(
      (item) => item.id === filters.categoryId
    )
    set("category", category?.handle ?? null)
    set("collection", filters.collectionId ? collectionHandles[filters.collectionId] ?? null : null)
    set("search", filters.search.trim() || null)
    set("kind", filters.kind || null)
    set("sort", filters.sort !== "featured" ? filters.sort : null)
    set("price", filters.priceRange || null)
    set("new", filters.isNew ? "1" : null)
    set("sale", filters.onSale ? "1" : null)
    const query = params.toString()
    const next = window.location.pathname + (query ? "?" + query : "") + window.location.hash
    if (next !== window.location.pathname + window.location.search + window.location.hash) {
      window.history.replaceState(window.history.state, "", next)
    }
  }, [filters, categories, collectionHandles, pick])
  const openFilters = useCallback(() => {
    filterTrigger.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    setFiltersOpen(true)
  }, [])
  const closeFilters = useCallback(() => {
    setFiltersOpen(false)
    /* Bez posunu: tlačítko Filtry bývá mimo obrazovku a obyčejné `focus()`
       k němu stránku odrolovalo — na telefonu skok z 800 na 63 px (13. 11. 2026). */
    window.requestAnimationFrame(() =>
      filterTrigger.current?.focus({ preventScroll: true })
    )
  }, [])

  useEffect(() => {
    if (!filtersOpen) return

    const previousOverflow = document.body.style.overflow
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeFilters()
    }

    document.body.style.overflow = "hidden"
    window.addEventListener("keydown", handleKeyDown)

    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [closeFilters, filtersOpen])

  useEffect(() => {
    if (initialQuery.current) {
      initialQuery.current = false
      return
    }

    /* Dokud běží obnova stavu, výpis si obsluhuje ona — a rovnou celý, ne jen
       první stránku. Zruší ji až skutečný zásah člověka (`cancelRestore`
       v `updateFilters`/`resetFilters`), ne tenhle efekt: ten se ve vývoji
       spustí dřív, než se obnovené filtry stihnou projevit ve stavu, a
       porovnávat hodnoty tu tedy znamená považovat vlastní obnovu za cizí
       zásah — naměřeno jako druhý dotaz, který výpis srazil na 16 kusů. */
    if (restoreInFlight.current) return

    const requestId = ++requestSequence.current
    const delay = filters.search.trim() ? 320 : 0

    setRefreshing(true)
    setLoadError(false)

    const timer = window.setTimeout(async () => {
      try {
        const payload = await listStoreCatalogue({
          filters,
          limit: PRODUCT_LIMIT,
          offset: 0,
          countryCode,
          onlyProductIds,
        })
        if (requestId !== requestSequence.current) return

        /* Stejný výpis jako teď → nic se nemění, ani poloha (13. 11. 2026). */
        const beze_zmeny =
          podpisVypisu(payload.products, payload.count) ===
          podpisVypisu(
            productsRef.current.slice(0, payload.products.length),
            resultCountRef.current
          )
        if (beze_zmeny) return

        setProducts(payload.products)
        setResultCount(payload.count)
        setAllLoaded(payload.products.length >= payload.count)
        /* Nový výpis od začátku (13. 11. 2026): po změně kategorie se stránka
           zkrátila (kategorie s dvěma kusy) a scroll zůstal, kde byl — tedy
           u dna, pod výsledky, s patičkou přes půl obrazovky. Kdo je pod
           začátkem katalogu, vrátí se na něj; Lenis si napřed přeměří hranici. */
        /* Až PO vykreslení nového výpisu (dva snímky), ne hned po
           `setProducts` — tehdy je na stránce ještě starý, dlouhý výpis, top
           katalogu vypadá v pořádku a zkrácení stránky přijde až potom:
           Safari pak posun usekne na konec a člověk kouká na patičku
           („při výběru kategorie se otevře dole", 19. 11. 2026). */
        naZacatekKatalogu()
      } catch (error) {
        if (requestId !== requestSequence.current) return
        console.error("Store catalogue query failed", error)
        setLoadError(true)
      } finally {
        if (requestId === requestSequence.current) setRefreshing(false)
      }
    }, delay)

    return () => {
      window.clearTimeout(timer)
      requestSequence.current += 1
    }
  }, [countryCode, filters, requestVersion, onlyProductIds])

  const activeChips = useMemo<FilterChip[]>(() => {
    const chips: FilterChip[] = []
    const category = categories.find((item) => item.id === filters.categoryId)
    if (category)
      chips.push({
        id: "category",
        label: category.name,
        onRemove: () => updateFilters({ categoryId: "" }),
      })
    if (filters.collectionId)
      chips.push({
        id: "collection",
        label: initialFilterLabel ?? "Kolekce",
        onRemove: () => updateFilters({ collectionId: "" }),
      })
    if (filters.priceRange)
      chips.push({
        id: "price",
        label: priceChipLabel(filters.priceRange, routeParams?.countryCode),
        onRemove: () => updateFilters({ priceRange: "" }),
      })
    if (filters.isNew)
      chips.push({
        id: "new",
        label: "Novinky",
        onRemove: () => updateFilters({ isNew: false }),
      })
    if (filters.onSale)
      chips.push({
        id: "sale",
        label: "Ve slevě",
        onRemove: () => updateFilters({ onSale: false }),
      })
    if (filters.kind)
      chips.push({
        id: "kind",
        label: kindLabels[filters.kind] ?? filters.kind,
        onRemove: () => updateFilters({ kind: "" }),
      })
    return chips
  }, [
    categories,
    filters.categoryId,
    filters.collectionId,
    filters.isNew,
    filters.onSale,
    filters.kind,
    filters.priceRange,
    initialFilterLabel,
    routeParams?.countryCode,
    updateFilters,
  ])

  const loadMore = useCallback(async () => {
    if (loading || allLoaded) return
    const requestId = ++requestSequence.current
    setLoading(true)
    setLoadError(false)

    try {
      const payload = await listStoreCatalogue({
        filters,
        limit: PRODUCT_LIMIT,
        offset: products.length,
        countryCode,
        onlyProductIds,
      })
      if (requestId !== requestSequence.current) return

      const knownIds = new Set(products.map((product) => product.id))
      const additions = payload.products.filter(
        (product) => !knownIds.has(product.id)
      )
      setProducts((current) => {
        return [...current, ...additions]
      })
      setResultCount(payload.count)
      setAllLoaded(products.length + additions.length >= payload.count)
    } catch (error) {
      if (requestId !== requestSequence.current) return
      console.error("Store catalogue pagination failed", error)
      setLoadError(true)
    } finally {
      if (requestId === requestSequence.current) setLoading(false)
    }
  }, [allLoaded, countryCode, filters, loading, products, onlyProductIds])

  /* Hero je schovaný — katalog teď stránku otevírá. Až se vrátí, vrátí se i tohle scrollování.
  const scrollToCatalogue = () => {
    if (catalogueRef.current) scrollWithLenis(catalogueRef.current)
  }
  */

  // Co přesně filtr právě vymezuje — jméno kategorie/kolekce pod titulkem sekce.
  const activeCategoryName = categories.find(
    (item) => item.id === filters.categoryId
  )?.name
  const activeCollectionTitle =
    navCollections.find((item) => item.id === filters.collectionId)?.title ??
    (filters.collectionId ? initialFilterLabel : undefined)
  const filterScope =
    [activeCollectionTitle, activeCategoryName].filter(Boolean).join(" · ") ||
    "Vše"

  return (
    <main className={styles.root}>
      {/* <ShopHero
        productCount={totalCount || products.length}
        onExplore={scrollToCatalogue}
      /> */}

      <section
        ref={catalogueRef}
        className={styles.catalogue}
        id="store-catalogue"
        data-scroll-section
        data-scroll-label="Katalog"
        aria-label="Katalog produktů"
      >
        {pick?.banner}

        {pick ? (
          <header className={styles.introduction}>
            <p>
              {pick.intro.eyebrow}
              <span className={styles.filterScope}>{filterScope}</span>
            </p>
            <h2>
              {pick.intro.title}
              <br />
              <em>{pick.intro.accent}</em>
            </h2>
            <span>{pick.intro.text}</span>
          </header>
        ) : (
          <header className={styles.introduction}>
            {/* Obočí a nadpis v holých spanech: `editable` píše celé pole,
                a odstavec `p` nese ještě rozsah filtru, h2 i zvýraznění. */}
            <p>
              <span {...editable(block, "accent.0")}>{introEyebrow}</span>
              <span className={styles.filterScope}>{filterScope}</span>
            </p>
            <h2>
              <span {...editable(block, "title")}>{introTitle}</span>
              <br />
              <em {...editable(block, "headline")}>{introAccent}</em>
            </h2>
            <span {...editable(block, "body")}>{introText}</span>
          </header>
        )}

        <div className={styles.layout}>
          <FilterPanel
            navCollections={navCollections}
            categories={categories}
            filters={filters}
            isOpen={filtersOpen}
            onChange={updateFilters}
            onClose={closeFilters}
            onReset={resetFilters}
            categoriesOnly={Boolean(pick)}
            copy={texts}
          />

          <div className={styles.results}>
            <ShopToolbar
              chips={activeChips}
              count={resultCount}
              search={filters.search}
              sort={filters.sort}
              filtersOpen={filtersOpen}
              filterLabel={pick ? "Kategorie" : undefined}
              onOpenFilters={openFilters}
              onSearch={(search) => updateFilters({ search })}
              onSort={(sort) => updateFilters({ sort })}
            />
            <ProductGrid
              products={products}
              loading={loading}
              refreshing={refreshing}
              loadError={loadError}
              canLoadMore={!allLoaded}
              total={resultCount}
              loadedCount={products.length}
              onLoadMore={loadMore}
              onRetry={() => setRequestVersion((current) => current + 1)}
              onReset={resetFilters}
              productHref={pick?.productHref}
              hideCardActions={Boolean(pick)}
              copy={texts}
            />
          </div>
        </div>
      </section>
    </main>
  )
}
