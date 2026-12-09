"use client"

/*
 * E-shop FoM — klientská část: hero, nadpis výpisu (přechod z hera), filtry,
 * lišta a mřížka. Celý katalog přijde ze serveru jednou (`listStoreCatalogue`)
 * a filtruje se tady jako v prototypu: kategorie, cena, barva, velikost,
 * dostupnost s počty, hledání (relevance a překlepy z `filterCatalogue`)
 * a řazení. Stav filtrů se zrcadlí do adresy (`history.replaceState`), takže
 * obnovení stránky i sdílený odkaz drží výběr.
 */
import { editable } from "@c3studium/valecms/edit"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { jeObnoveniStranky, prisliJsmeZpet } from "@lib/helpers/navigace-zpet"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { hasEmptyShelf } from "@lib/util/availability"
import { filterCatalogue } from "@lib/util/catalogue-filter"
import { convertToLocale } from "@lib/util/money"
import { fillPlaceholders, itemFieldPath, itemText, type CopyBlock } from "@lib/util/site-copy"
import type { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import type { ShopSlide } from "@modules/home/ShopCta/slides"
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react"
import Background from "./Background"
import {
  buildViews,
  COLORS,
  EMPTY_FILTERS,
  filtersToSearch,
  matches,
  productsWord,
  sortSizes,
  SORTS,
  type FomColor,
  type FomFilters,
  type ShopCategoryView,
  type SortKey,
} from "./catalogue"
import Filters, { activeFilterCount, type CategoryFacet } from "./Filters"
import Hero from "./Hero"
import ProductCard from "./ProductCard"
import { PAGE_EDGES, tornNote } from "./torn"
import { useHeadingMorph, type MorphRefs } from "./useHeadingMorph"
import s from "./style.module.scss"

const PAGE = 24
const VISIBLE_KEY = "fom-eshop-visible"

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ")

export type FomStoreBlocks = {
  hero?: CopyBlock
  uvod?: CopyBlock
  vyhody?: CopyBlock
  filtry?: CopyBlock
  vypis?: CopyBlock
}

type Props = {
  countryCode: string
  products: HttpTypes.StoreProduct[]
  categories: (ShopCategoryView & { parentHandle?: string | null })[]
  slides: ShopSlide[]
  initial: FomFilters
  blocks: FomStoreBlocks
  loadError?: boolean
}

const sameFilters = (a: FomFilters, b: FomFilters) => JSON.stringify(a) === JSON.stringify(b)

export default function FomStoreClient({ countryCode, products, categories, slides, initial, blocks, loadError }: Props) {
  useEditRerender()
  const router = useRouter()
  const reduced = useSiteReducedMotion()
  const { uvod, vyhody, filtry, vypis, hero } = blocks

  const [filters, setFilters] = useState<FomFilters>(initial)
  const [visible, setVisible] = useState(PAGE)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [hot, setHot] = useState(false)
  const [reveal, setReveal] = useState<"observe" | "now">("observe")
  const shopRef = useRef<HTMLElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const fBtnRef = useRef<HTMLButtonElement>(null)

  /* ── texty ─────────────────────────────────────────────────────────────── */
  const t = (block: CopyBlock | undefined, label: string, fallback: string, field: "value" | "note" = "value") =>
    itemText(block, label, fallback, field)
  const ed = (block: CopyBlock | undefined, label: string, field: "value" | "note" = "value") => {
    const path = itemFieldPath(block, label, field)
    return path ? editable(block, path) : {}
  }
  const title = uvod?.title?.trim() || "Merch, co"
  const headline = uvod?.headline?.trim() || "vydrží"

  /* ── přechod nadpisu ───────────────────────────────────────────────────── */
  const refs: MorphRefs = {
    sheet: useRef<HTMLDivElement>(null),
    stage: useRef<HTMLDivElement>(null),
    heroCopy: useRef<HTMLDivElement>(null),
    g1: useRef<HTMLElement>(null),
    g2: useRef<HTMLElement>(null),
    gsub: useRef<HTMLElement>(null),
    ghost: useRef<HTMLElement>(null),
    h1: useRef<HTMLElement>(null),
    m1: useRef<HTMLElement>(null),
    m2: useRef<HTMLElement>(null),
    m3: useRef<HTMLElement>(null),
    shead: useRef<HTMLElement>(null),
    crumbs: useRef<HTMLElement>(null),
  }
  const morphRefs = useRef(refs).current
  const morph = useHeadingMorph(morphRefs, reduced)

  useEffect(() => {
    let reveal = 0
    const run = () => {
      morph.measure()
      reveal = window.setTimeout(() => {
        morphRefs.m1.current?.setAttribute("data-rv", "")
        morphRefs.m2.current?.setAttribute("data-rv", "")
      }, 250)
    }
    if (document.fonts?.ready) document.fonts.ready.then(run).catch(run)
    else run()
    return () => window.clearTimeout(reveal)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* ── katalog → pohledy karet, fasety ──────────────────────────────────── */
  const views = useMemo(() => buildViews(products, categories), [products, categories])
  const viewOf = useMemo(() => new Map(views.map((v) => [v.id, v])), [views])

  const currency = useMemo(() => {
    for (const p of products)
      for (const v of p.variants ?? []) {
        const code = (v as { calculated_price?: { currency_code?: string } }).calculated_price?.currency_code
        if (code) return code
      }
    return "czk"
  }, [products])

  const priceScale = useMemo(() => {
    const top = Math.max(0, ...views.map((v) => v.price ?? 0))
    const step = top > 2000 ? 100 : top >= 300 ? 50 : 10
    return { max: Math.ceil(top / step) * step, step, currency }
  }, [views, currency])

  const ranked = useMemo(() => {
    const sort = SORTS.find((x) => x.key === filters.sort)?.catalogue ?? "featured"
    return filterCatalogue(
      products,
      { categoryId: "", collectionId: "", isNew: false, onSale: false, priceRange: "", search: filters.q, sort },
      {
        priceOf: (p) => {
          const v = viewOf.get(p.id)
          return v?.price != null ? { price: v.price, sale: false } : null
        },
        shelfRankOf: (p) => (viewOf.get(p.id)?.stock === "prodano" ? 2 : hasEmptyShelf(p) ? 1 : 0),
        searchFieldsOf: (p) => {
          const v = viewOf.get(p.id)
          return {
            title: p.title,
            taxonomy: [
              ...(p.categories ?? []).map((c) => c.name),
              p.type?.value,
              (p as { collection?: { title?: string | null } | null }).collection?.title,
              ...(v?.colors.map((c) => c.label) ?? []),
            ],
            description: v?.description ?? p.description,
          }
        },
      }
    ).products
  }, [products, viewOf, filters.q, filters.sort])

  const list = useMemo(
    () => ranked.filter((p) => matches(viewOf.get(p.id)!, filters)),
    [ranked, viewOf, filters]
  )

  const categoryFacets = useMemo<CategoryFacet[]>(() => {
    const present = new Set(views.flatMap((v) => v.categoryHandles))
    return categories
      .filter((c) => present.has(c.handle) || filters.k.includes(c.handle))
      .filter((c) => !c.parentHandle || !present.has(c.parentHandle))
      .map((c) => ({
        handle: c.handle,
        name: c.name,
        count: ranked.filter((p) => {
          const v = viewOf.get(p.id)!
          return matches(v, filters, "k") && v.categoryHandles.includes(c.handle)
        }).length,
      }))
  }, [categories, views, ranked, viewOf, filters])

  const colorFacets = useMemo<FomColor[]>(() => {
    const map = new Map<string, FomColor>()
    for (const v of views) for (const c of v.colors) if (!map.has(c.key)) map.set(c.key, c)
    const order = Object.keys(COLORS)
    return Array.from(map.values()).sort((a, b) => {
      const ia = order.indexOf(a.key)
      const ib = order.indexOf(b.key)
      if (ia >= 0 && ib >= 0) return ia - ib
      if (ia >= 0) return -1
      if (ib >= 0) return 1
      return a.label.localeCompare(b.label, "cs")
    })
  }, [views])

  const sizeFacets = useMemo(() => sortSizes(Array.from(new Set(views.flatMap((v) => v.sizes)))), [views])

  /* ── změny filtrů ──────────────────────────────────────────────────────── */
  const update = useCallback((patch: Partial<FomFilters>) => {
    setFilters((f) => ({ ...f, ...patch }))
    setVisible(PAGE)
    setReveal("now")
  }, [])

  const clearAll = useCallback(() => {
    setFilters((f) => ({ ...EMPTY_FILTERS, sort: f.sort }))
    setVisible(PAGE)
    setReveal("now")
  }, [])

  const toListing = useCallback(() => {
    const shop = shopRef.current
    if (shop) scrollWithLenis(shop, { immediate: reduced })
  }, [reduced])

  /* Kategorie z hera (prototyp `setCat`): zrušit ostatní filtry, nastavit jednu. */
  const onCategory = useCallback(
    (handle: string | null) => {
      if (handle) {
        setFilters((f) => ({ ...EMPTY_FILTERS, sort: f.sort, k: [handle] }))
        setVisible(PAGE)
        setReveal("now")
      }
      toListing()
    },
    [toListing]
  )

  /* Filtry do adresy — tiše, bez záznamu v historii. */
  useEffect(() => {
    const params = filtersToSearch(filters, new URLSearchParams(window.location.search))
    const query = params.toString()
    const next = window.location.pathname + (query ? `?${query}` : "") + window.location.hash
    if (next !== window.location.pathname + window.location.search + window.location.hash) {
      window.history.replaceState(window.history.state, "", next)
    }
  }, [filters])

  /* Nová adresa ze serveru (hledání v hlavičce, odkaz na kategorii z menu,
     když už je člověk v obchodě) → převzít její filtry a dojet na výpis. */
  const lastInitial = useRef(initial)
  useEffect(() => {
    if (sameFilters(lastInitial.current, initial)) return
    lastInitial.current = initial
    setFilters(initial)
    setVisible(PAGE)
    setReveal("now")
    requestAnimationFrame(toListing)
  }, [initial, toListing])

  /* Příchod s kategorií nebo hledáním (z úvodní stránky, z hledání) → rovnou výpis. */
  useEffect(() => {
    if (prisliJsmeZpet() || jeObnoveniStranky()) return
    if (!initial.k.length && !initial.q) return
    let b = 0
    const a = requestAnimationFrame(() => {
      b = requestAnimationFrame(() => {
        const shop = shopRef.current
        if (shop) scrollWithLenis(shop, { immediate: true })
      })
    })
    return () => {
      cancelAnimationFrame(a)
      cancelAnimationFrame(b)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* Kolik karet bylo vidět, když člověk odešel na výrobek — po návratu zpět stejně. */
  useLayoutEffect(() => {
    if (!prisliJsmeZpet()) return
    try {
      const saved = JSON.parse(sessionStorage.getItem(VISIBLE_KEY) ?? "null") as { url: string; n: number } | null
      if (saved && saved.url === window.location.pathname + window.location.search && saved.n > PAGE) setVisible(saved.n)
    } catch {
      /* bez paměti relace se jen začne od první stránky */
    }
  }, [])

  useEffect(() => {
    const grid = gridRef.current
    if (!grid) return
    const onClick = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.("a[href*='/products/']")) return
      try {
        sessionStorage.setItem(VISIBLE_KEY, JSON.stringify({ url: window.location.pathname + window.location.search, n: visible }))
      } catch {
        /* nevadí */
      }
    }
    grid.addEventListener("click", onClick, true)
    return () => grid.removeEventListener("click", onClick, true)
  }, [visible])

  /* Občasný drobný glitch náhodné karty v obraze (prototyp: idle micro glitch). */
  useEffect(() => {
    if (reduced) return
    let timer = 0
    let off = 0
    const tick = () => {
      timer = window.setTimeout(() => {
        const grid = gridRef.current
        if (grid && !document.hidden) {
          const vh = document.documentElement.clientHeight
          const cards = Array.from(grid.querySelectorAll<HTMLElement>("[data-fom-card]")).filter((c) => {
            const r = c.getBoundingClientRect()
            return r.bottom > 0 && r.top < vh && !c.matches(":hover")
          })
          if (cards.length) {
            const c = cards[(Math.random() * cards.length) | 0]
            c.setAttribute("data-mg", "")
            off = window.setTimeout(() => c.removeAttribute("data-mg"), 320)
          }
        }
        tick()
      }, 2200 + Math.random() * 3200)
    }
    tick()
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(off)
    }
  }, [reduced])

  /* ── spodní list filtrů ────────────────────────────────────────────────── */
  const openSheet = () => setSheetOpen(true)
  const closeSheet = useCallback(() => {
    setSheetOpen(false)
    requestAnimationFrame(() => fBtnRef.current?.focus({ preventScroll: true }))
  }, [])
  const doneSheet = useCallback(() => {
    closeSheet()
    const grid = gridRef.current
    if (grid) scrollWithLenis(grid, { offset: -120 })
  }, [closeSheet])

  /* ── štítky aktivních filtrů ───────────────────────────────────────────── */
  const fmt = (n: number) => convertToLocale({ amount: n, currency_code: currency })
  const chips: { id: string; label: string; remove: () => void }[] = []
  for (const k of filters.k)
    chips.push({
      id: `k:${k}`,
      label: categories.find((c) => c.handle === k)?.name ?? k,
      remove: () => update({ k: filters.k.filter((x) => x !== k) }),
    })
  for (const c of filters.c)
    chips.push({
      id: `c:${c}`,
      label: colorFacets.find((x) => x.key === c)?.label ?? COLORS[c]?.label ?? c,
      remove: () => update({ c: filters.c.filter((x) => x !== c) }),
    })
  for (const z of filters.s)
    chips.push({ id: `s:${z}`, label: `Vel. ${z}`, remove: () => update({ s: filters.s.filter((x) => x !== z) }) })
  if (filters.a) chips.push({ id: "a", label: "Skladem", remove: () => update({ a: false }) })
  if (filters.pmin != null || filters.pmax != null)
    chips.push({
      id: "p",
      label: `${fmt(filters.pmin ?? 0)} – ${fmt(filters.pmax ?? priceScale.max)}`,
      remove: () => update({ pmin: null, pmax: null }),
    })
  if (filters.q) chips.push({ id: "q", label: `„${filters.q}“`, remove: () => update({ q: "" }) })

  const active = activeFilterCount(filters)
  const total = products.length
  const shown = list.slice(0, visible)
  const crumbCat = filters.k.length === 1 ? categories.find((c) => c.handle === filters.k[0])?.name : null
  const listVersion = `${list.length}:${shown.length}:${filters.k.join()}`
  const emptyLines = t(vypis, "prazdny", "Nic takového tu zatím nemáme.\nZkus ubrat filtr.").split(/\n|<br\s*\/?>/i)

  const h1Hot = () => {
    if (morph.onHero()) setHot(true)
  }

  return (
    <div className={s.page} style={PAGE_EDGES as unknown as CSSProperties}>
      <Hero
        block={hero}
        slides={slides}
        categories={categoryFacets.map(({ handle, name }) => ({ handle, name })).slice(0, 4)}
        title={title}
        headline={headline}
        refs={morphRefs}
        hot={hot}
        setHot={setHot}
        onCategory={onCategory}
        onLayout={morph.measure}
      />

      <section
        ref={shopRef}
        className={cx(s.shop, sheetOpen && s.fopen)}
        id="obchod"
        aria-labelledby="eshop-title"
      >
        <Background version={listVersion} />
        <div className={s.sideword} aria-hidden="true">
          <b>OBCHOD</b>
        </div>

        <nav ref={morphRefs.crumbs} className={s.crumbs} aria-label="Drobečková navigace" data-bg-keep="">
          <LocalizedClientLink href="/">
            <span {...ed(uvod, "drobky.domu")}>{t(uvod, "drobky.domu", "Domů")}</span>
          </LocalizedClientLink>
          <i aria-hidden="true">/</i>
          <a href="#obchod" onClick={(e) => (e.preventDefault(), clearAll())}>
            <span {...ed(uvod, "drobky.eshop")}>{t(uvod, "drobky.eshop", "E-shop")}</span>
          </a>
          <i aria-hidden="true">/</i>
          <span aria-current="page">{crumbCat ?? <span {...ed(uvod, "drobky.vse")}>{t(uvod, "drobky.vse", "Vše")}</span>}</span>
        </nav>

        <div ref={morphRefs.shead as RefObject<HTMLDivElement>} className={s.shead} data-bg-keep="">
          <div>
            <h1
              ref={morphRefs.h1 as RefObject<HTMLHeadingElement>}
              id="eshop-title"
              className={cx(s.title, hot && s.hot)}
              onPointerEnter={h1Hot}
              onPointerLeave={() => setHot(false)}
            >
              <span ref={morphRefs.m1 as RefObject<HTMLSpanElement>} className={s.mv} {...editable(uvod, "title")}>
                {title}
              </span>{" "}
              <span ref={morphRefs.m2 as RefObject<HTMLSpanElement>} className={s.mv}>
                <span className={s.u}>
                  <span {...editable(uvod, "headline")}>{headline}</span>
                  <svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
                    <path pathLength={1} d="M2 7 C 20 3, 45 9, 62 5 S 90 4, 98 6" />
                  </svg>
                </span>
              </span>
            </h1>
            <p ref={morphRefs.m3 as RefObject<HTMLParagraphElement>} className={cx(s.mv, s.lead)}>
              <span {...ed(uvod, "perex")}>
                {t(uvod, "perex", "Mikiny a trička, ve kterých sami trénujeme. Pohodlné do skoku i do města.")}
              </span>{" "}
              <b {...ed(uvod, "perex.b")}>{t(uvod, "perex.b", "Každý nákup podporuje kroužky a kempy.")}</b>
            </p>
          </div>
          <div className={s.perks}>
            <div className={cx(s.note, s.tape)} style={{ "--r": "2deg", "--nc": tornNote(200) } as CSSProperties}>
              <small {...ed(vyhody, "doprava", "note")}>{t(vyhody, "doprava", "Doprava", "note")}</small>
              <span {...ed(vyhody, "doprava")}>{t(vyhody, "doprava", "od 79 Kč, na tréninku zdarma")}</span>
            </div>
            <div className={cx(s.note, s.noteY)} style={{ "--r": "-3deg", "--nc": tornNote(201) } as CSSProperties}>
              <small {...ed(vyhody, "vraceni", "note")}>{t(vyhody, "vraceni", "Velikost nesedí?", "note")}</small>
              <span {...ed(vyhody, "vraceni")}>{t(vyhody, "vraceni", "Vrácení do 30 dní")}</span>
            </div>
          </div>
        </div>

        <div className={s.layout}>
          <Filters
            filters={filters}
            categories={categoryFacets}
            colors={colorFacets}
            sizes={sizeFacets}
            price={priceScale}
            resultCount={list.length}
            activeCount={active}
            open={sheetOpen}
            onClose={closeSheet}
            onDone={doneSheet}
            onChange={update}
            onClear={clearAll}
            block={filtry}
          />

          <div className={s.results}>
            <div className={s.bar} data-bg-keep="">
              <button
                ref={fBtnRef}
                type="button"
                className={s.fbtn}
                aria-expanded={sheetOpen}
                onClick={openSheet}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M3 6h18M6 12h12M10 18h4" />
                </svg>
                <span {...ed(filtry, "nadpis")}>{t(filtry, "nadpis", "Filtry")}</span>
                {active > 0 && <em>{active}</em>}
              </button>
              <p className={s.count} aria-live="polite">
                <b>{list.length}</b>
                {list.length === total ? (
                  <span {...ed(vypis, "pocet.vse")}>{t(vypis, "pocet.vse", "Zobrazeny všechny produkty")}</span>
                ) : (
                  <span>
                    {fillPlaceholders(t(vypis, "pocet.z", "z {celkem} {produktu}"), {
                      celkem: String(total),
                      produktu: productsWord(total),
                    })}
                  </span>
                )}
              </p>
              <div className={s.chips}>
                {chips.map((c) => (
                  <button key={c.id} type="button" onClick={c.remove} aria-label={`Odebrat filtr ${c.label}`}>
                    {c.label}
                    <i aria-hidden="true">×</i>
                  </button>
                ))}
              </div>
              <label className={s.sort}>
                <span {...ed(vypis, "radit")}>{t(vypis, "radit", "Řadit:")}</span>
                <select
                  value={filters.sort}
                  aria-label={t(vypis, "radit", "Řadit:").replace(/:$/, "")}
                  onChange={(e) => update({ sort: e.target.value as SortKey })}
                >
                  {SORTS.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div ref={gridRef} className={s.grid}>
              {loadError ? (
                <div className={s.empty}>
                  <div className={cx(s.note, s.tape)} style={{ "--r": "-2deg", "--nc": tornNote(98) } as CSSProperties}>
                    <span {...ed(vypis, "chyba")}>
                      {t(vypis, "chyba", "Katalog se teď nepodařilo načíst. Zkus to prosím za chvíli.")}
                    </span>
                  </div>
                  <button type="button" onClick={() => router.refresh()}>
                    <span {...ed(vypis, "chyba.tlacitko")}>{t(vypis, "chyba.tlacitko", "Zkusit znovu")}</span>
                  </button>
                </div>
              ) : shown.length ? (
                shown.map((p, i) => (
                  <ProductCard
                    key={p.id}
                    product={p}
                    view={viewOf.get(p.id)!}
                    countryCode={countryCode}
                    texts={vypis}
                    index={i}
                    reveal={reveal}
                    onRevealed={() => setReveal("now")}
                    priority={i < 2}
                  />
                ))
              ) : (
                <div className={s.empty}>
                  <div className={cx(s.note, s.tape)} style={{ "--r": "-2deg", "--nc": tornNote(99) } as CSSProperties}>
                    <span {...ed(vypis, "prazdny")}>
                      {emptyLines.map((line, i) => (
                        <span key={i}>
                          {i > 0 && <br />}
                          {line.trim()}
                        </span>
                      ))}
                    </span>
                  </div>
                  {active > 0 && (
                    <button type="button" onClick={clearAll}>
                      <span {...ed(vypis, "prazdny.tlacitko")}>{t(vypis, "prazdny.tlacitko", "Zrušit filtry")}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {list.length > shown.length && (
              <div className={s.moreRow}>
                <button type="button" className={s.more} onClick={() => setVisible((n) => n + PAGE)}>
                  <span {...ed(vypis, "dalsi")}>{t(vypis, "dalsi", "Zobrazit další")}</span>
                  <small>
                    {shown.length} / {list.length}
                  </small>
                </button>
              </div>
            )}
          </div>
        </div>

        <div className={cx(s.scrim, sheetOpen && s.scrimOn)} onClick={closeSheet} aria-hidden="true" />
      </section>
    </div>
  )
}
