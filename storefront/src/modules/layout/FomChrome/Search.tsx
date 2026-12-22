"use client"

/* Náhledy výrobků jsou adresy z backendu (libovolný hostitel) — obyčejné <img>, jako v objednávkách. */
/* eslint-disable @next/next/no-img-element */

import { surfaceRoot, useStudioSurface } from "@c3studium/valecms/edit"
import { useRouter } from "next/navigation"
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"

import { listStoreCatalogue } from "@lib/data/products"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { getProductPrice } from "@lib/util/get-product-price"
import { normalizeSearch, rankBySearch } from "@lib/util/search-rank"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { iconOf, type FomIcon } from "@modules/store/FomStore/catalogue"
import { ProductIcon } from "@modules/store/FomStore/ProductCard/icons"
import { editable } from "@c3studium/valecms/edit"

import { activityFromHash } from "./activities"
import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { SEARCH, SEARCH_PAGES } from "./copy"
import { useFocusTrap } from "./hooks"
import { SearchIcon } from "./icons"

import s from "./style.module.scss"
import m from "./menu.module.scss"

type Hit = { kicker: string; text: string; href: string; keywords?: string; img?: string; icon?: FomIcon; price?: string }

/** Fotka výrobku, bez ní kreslená ikona jako v mřížce obchodu. */
function HitPic({ hit }: { hit: Hit }) {
  if (hit.img) return <img src={hit.img} alt="" loading="lazy" />
  return hit.icon ? <ProductIcon icon={hit.icon} className={m.pic} /> : null
}

const PRODUCT_LIMIT = 5
const FEATURED_LIMIT = 6

/**
 * Hledání (prototyp `#chSearch`): stránky webu a otázky FAQ se hledají hned
 * v prohlížeči (`rankBySearch` — bez diakritiky, s tolerancí koncovek
 * a překlepů), výrobky přes katalog obchodu (`listStoreCatalogue`, stejné
 * řazení podle relevance jako obchod), s krátkou prodlevou po psaní.
 */
export default function Search() {
  useEditRerender()
  const router = useRouter()
  const { data, open, hide, href, countryCode, showActivity } = useChrome()
  const block = data.blocks.search
  const t = (
    label: "nadpis" | "vzor" | "nic.veta" | "vysledky.e-shop" | "doporuceno" | "doporuceno.vse"
  ) =>
    itemText(block, label, SEARCH[label])
  const chips = block?.accent?.filter((chip) => chip?.trim()).length
    ? block.accent.filter((chip) => chip?.trim())
    : [...SEARCH.chips]

  const studio = useStudioSurface("hledani")
  const isOpen = open === "search" || studio
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, open === "search")

  const [query, setQuery] = useState("")
  const [products, setProducts] = useState<Hit[]>([])
  const [loading, setLoading] = useState(false)
  const request = useRef(0)

  const normalized = normalizeSearch(query)
  const active = normalized.length >= 2

  /* Stránky a FAQ — v paměti. */
  const local = useMemo(() => {
    if (!active) return { pages: [] as Hit[], faq: [] as Hit[] }
    const fields = (hit: Hit) => ({ title: hit.text, taxonomy: [hit.kicker, hit.keywords] })
    const faqHits: Hit[] = data.faq.map((row) => ({ kicker: "FAQ", text: row.q, href: "/dotazy" }))
    return {
      pages: rankBySearch(SEARCH_PAGES, query, fields).slice(0, 4),
      faq: rankBySearch(faqHits, query, fields).slice(0, 3),
    }
  }, [active, query, data.faq])

  const toHit = (product: Awaited<ReturnType<typeof listStoreCatalogue>>["products"][number]): Hit => {
    let price = ""
    try {
      price = getProductPrice({ product }).cheapestPrice?.calculated_price ?? ""
    } catch {
      price = ""
    }
    return {
      kicker: t("vysledky.e-shop"),
      text: product.title ?? "",
      href: `/products/${product.handle}`,
      img: product.thumbnail || product.images?.[0]?.url || undefined,
      icon: iconOf(product, (product.categories ?? []).flatMap((category) => (category?.handle ? [category.handle] : []))),
      price,
    }
  }

  /* Výrobky — z katalogu obchodu, 250 ms po posledním znaku. */
  useEffect(() => {
    const id = ++request.current
    if (!active) {
      setProducts([])
      setLoading(false)
      return
    }
    setLoading(true)
    const timer = window.setTimeout(async () => {
      try {
        const page = await listStoreCatalogue({
          filters: {
            categoryId: "",
            collectionId: "",
            isNew: false,
            onSale: false,
            priceRange: "",
            search: query.trim(),
            sort: "featured",
          },
          limit: PRODUCT_LIMIT,
          countryCode,
        })
        if (id !== request.current) return
        setProducts(
          page.products.filter((product) => product.handle).map(toHit)
        )
      } catch {
        if (id === request.current) setProducts([])
      } finally {
        if (id === request.current) setLoading(false)
      }
    }, 250)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, query, countryCode])

  /* Výrobky hned po otevření (bez psaní) — lišta slibuje „Hledat produkty", tak je ukázat. */
  const [featured, setFeatured] = useState<Hit[]>([])
  const featuredLoaded = useRef(false)
  useEffect(() => {
    if (!isOpen || featuredLoaded.current) return
    featuredLoaded.current = true
    listStoreCatalogue({
      filters: { categoryId: "", collectionId: "", isNew: false, onSale: false, priceRange: "", search: "", sort: "featured" },
      limit: FEATURED_LIMIT,
      countryCode,
    })
      .then((page) => setFeatured(page.products.filter((product) => product.handle).map(toHit)))
      .catch(() => {
        featuredLoaded.current = false
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, countryCode])

  const results: Hit[] = [...local.pages, ...products, ...local.faq]

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!active) return
    const first = results[0]
    /* Aktivita (Enter na „Tábory") = okno aktivity, ne přechod. */
    const activity = first ? activityFromHash(first.href) : null
    if (activity) return showActivity(activity)
    hide({ now: true, focus: false })
    router.push(first ? href(first.href) : href(`/store?search=${encodeURIComponent(query.trim())}`))
  }

  return (
    <div
      ref={ref}
      id="fom-search"
      className={m.full}
      role="dialog"
      aria-modal="true"
      aria-label={t("nadpis")}
      hidden={!isOpen}
      data-testid="search-modal-container"
      data-lenis-prevent
      {...surfaceRoot("hledani")}
    >
      <div className={m.inner}>
        <div className={s.top}>
          <span className={s.k} {...editableItem(block, "nadpis")}>
            {t("nadpis")}
          </span>
          <button type="button" className={s.x} aria-label="Zavřít" onClick={() => hide()}>
            ✕
          </button>
        </div>

        <form role="search" onSubmit={submit}>
          <label className={m.sbox}>
            <SearchIcon />
            <span className={m.hidden}>{t("nadpis")}</span>
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("vzor")}
              autoComplete="off"
              enterKeyHint="search"
              data-testid="search-input"
            />
          </label>
        </form>

        <div className={m.chips}>
          {chips.map((chip, index) => (
            <button
              key={`${chip}-${index}`}
              type="button"
              onClick={() => setQuery(chip)}
              {...editable(block, `accent.${index}`)}
            >
              {chip}
            </button>
          ))}
        </div>

        <div className={m.res} data-testid="search-results" aria-live="polite">
          {active &&
            results.map((hit, index) => (
              <ChromeLink
                key={`${hit.href}-${index}`}
                to={hit.href}
                data-testid="search-result"
                data-product={hit.img !== undefined || hit.price ? "" : undefined}
              >
                {hit.img !== undefined || hit.price ? (
                  <span className={m.thumb} aria-hidden="true">
                    <HitPic hit={hit} />
                  </span>
                ) : null}
                <span className={m.hitText}>
                  <small>{hit.kicker}</small>
                  <span data-testid="search-result-title">{hit.text}</span>
                </span>
                {hit.price ? <b className={m.hitPrice}>{hit.price}</b> : null}
              </ChromeLink>
            ))}
          {active && !results.length && !loading && (
            <p data-testid="no-search-results-container" {...editableItem(block, "nic.veta")}>
              {t("nic.veta")}
            </p>
          )}
          {active && !results.length && loading && <p>Hledám…</p>}
        </div>

        {!active && featured.length > 0 ? (
          <section className={m.feat} aria-label={t("doporuceno")}>
            <div className={m.featHead}>
              <small {...editableItem(block, "doporuceno")}>{t("doporuceno")}</small>
              <ChromeLink to="/store" {...editableItem(block, "doporuceno.vse")}>
                {t("doporuceno.vse")} →
              </ChromeLink>
            </div>
            <div className={m.featGrid}>
              {featured.map((hit) => (
                <ChromeLink key={hit.href} to={hit.href} className={m.featCard} data-testid="search-featured">
                  <span className={m.featImg} aria-hidden="true">
                    <HitPic hit={hit} />
                  </span>
                  <span className={m.featName}>{hit.text}</span>
                  {hit.price ? <b>{hit.price}</b> : null}
                </ChromeLink>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  )
}
