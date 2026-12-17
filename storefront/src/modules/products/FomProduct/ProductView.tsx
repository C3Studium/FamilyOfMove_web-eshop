"use client"

import { useGate } from "@/motion/LoadProvider"
import { editable } from "@c3studium/valecms/edit"
import { FOM_SHOP } from "@lib/fom-shop"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { addToCart } from "@lib/data/cart"
import type { BundleProduct } from "@lib/data/products"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import {
  availabilityLabel,
  isPurchasable,
  maxPurchasableQuantity,
  productAvailability,
  variantAvailability,
} from "@lib/util/availability"
import { toCzechErrorMessage } from "@lib/util/error-messages"
import { madeToOrderMetadata, type ProductionProfile } from "@lib/util/made-to-order"
import { withCount } from "@lib/util/plurals"
import { isPriceOnRequest } from "@lib/util/price-on-request"
import type { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react"

import BuyBox, { sizeChart, type AddState, type Opt } from "./BuyBox"
import { copyOf } from "./copy"
import Faq from "./Faq"
import Gallery from "./Gallery"
import { usePriceInfo } from "./Price"
import { restartClass } from "./glitch"
import {
  isColorOption,
  isSizeOption,
  looksCutOut,
  optionsOf,
  titleLines,
  variantFor,
  type OptionMap,
  type ProductBlocks,
  type ProductCategory,
  type Shot,
} from "./shared"
import Stars from "./Stars"
import { EDGES } from "./torn"
import s from "./style.module.scss"

export type ProductViewProps = {
  product: HttpTypes.StoreProduct
  region: HttpTypes.StoreRegion
  countryCode: string
  category: ProductCategory | null
  categoryHandles: string[]
  bundle?: BundleProduct
  wishlistItems: any[]
  isAuthenticated: boolean
  hasSavedAddress: boolean
  productionProfile: ProductionProfile | null
  rating: { average: number; count: number }
  blocks: ProductBlocks
}

const LEAD_WORDS = 30

/* Výchozí body „proč" — obecné věty z prototypu (ta o kapuci patří jen mikině). */
const WHY = ["Logo, které poznají na každém spotu", "Nákup podporuje kroužky a kempy"]

const initialChoice = (product: HttpTypes.StoreProduct, opts: Opt[]): OptionMap => {
  const first =
    product.variants?.find((variant) => isPurchasable(variantAvailability(variant))) ??
    product.variants?.[0]
  const base = optionsOf(first)
  const chosen: OptionMap = {}
  for (const opt of opts) {
    if (opt.values.length === 1) chosen[opt.id] = opt.values[0]
    else if (opt.kind !== "size") chosen[opt.id] = base[opt.id]
  }
  return chosen
}

/**
 * Stránka výrobku Family of Move — klientská část (prototyp 05-produkt):
 * vlevo co to je (drobečky, název, popis, hodnocení, proč, tři řádky FAQ),
 * uprostřed galerie, vpravo detail s cenou, výběrem barvy a velikosti
 * a nákupem; na telefonu lišta „Do košíku" dole.
 *
 * Nákup je dosavadní logika obchodu (varianty, sklad, zakázka, poukazy,
 * balíčky, cena po domluvě) — viz `BuyBox`.
 */
export default function ProductView(props: ProductViewProps) {
  const { product, countryCode, category, categoryHandles, bundle, productionProfile, rating, blocks } = props
  useEditRerender()
  const reduced = useSiteReducedMotion()
  const { go } = useGate()
  const main = copyOf(blocks.hlavni)

  const meta = (product.metadata ?? {}) as Record<string, unknown>

  /* ── volby ─────────────────────────────────────────────── */
  const opts = useMemo<Opt[]>(
    () =>
      bundle
        ? []
        : (product.options ?? []).map((option) => ({
            id: option.id,
            title: option.title ?? "",
            kind: isColorOption(option.title) ? "color" : isSizeOption(option.title) ? "size" : "other",
            values: Array.from(new Set((option.values ?? []).map((value) => value.value).filter(Boolean))),
          })),
    [product.options, bundle]
  )
  const [chosen, setChosen] = useState<OptionMap>(() => initialChoice(product, opts))
  const [quantity, setQuantity] = useState(1)
  const [addState, setAddState] = useState<AddState>({ kind: "idle" })
  const [missingPing, setMissingPing] = useState(0)
  const [hot, setHot] = useState(false)
  const [burst, setBurst] = useState(0)
  const [faqOpen, setFaqOpen] = useState(0)
  const [barOn, setBarOn] = useState(false)
  const resetTimer = useRef(0)

  /* Jiný výrobek (navigace bez nového mountu) = výchozí výběr. */
  const productId = product.id
  const firstProduct = useRef(productId)
  useEffect(() => {
    if (firstProduct.current === productId) return
    firstProduct.current = productId
    setChosen(initialChoice(product, opts))
    setQuantity(1)
    setAddState({ kind: "idle" })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productId])

  useEffect(() => () => window.clearTimeout(resetTimer.current), [])

  const selectedVariant = useMemo(() => variantFor(product, chosen), [product, chosen])
  const missing = opts.filter((opt) => opt.values.length > 1 && !chosen[opt.id])
  const availability = selectedVariant
    ? variantAvailability(selectedVariant)
    : productAvailability(product)
  const inStock = isPurchasable(availability)
  const priceInfo = usePriceInfo(product, selectedVariant)
  const maxQuantity = selectedVariant ? Math.max(1, maxPurchasableQuantity(selectedVariant)) : 10

  useEffect(() => {
    setQuantity((q) => Math.min(Math.max(1, q), maxQuantity))
  }, [maxQuantity])

  /** Stav hodnoty volby: jde koupit, je vyprodaná, nebo kombinace neexistuje. */
  const valueState = useCallback(
    (opt: Opt, value: string): "ok" | "sold" | "missing" => {
      const candidate = { ...chosen, [opt.id]: value }
      const matching = (product.variants ?? []).filter((variant) => {
        const own = optionsOf(variant)
        return Object.entries(candidate).every(([id, v]) => v === undefined || own[id] === undefined || own[id] === v)
      })
      if (!matching.length) return "missing"
      return matching.some((variant) => isPurchasable(variantAvailability(variant))) ? "ok" : "sold"
    },
    [chosen, product.variants]
  )

  const titleRef = useRef<HTMLHeadingElement>(null)
  const glitchTitle = useCallback(() => {
    if (!reduced) restartClass(titleRef.current, s.g)
  }, [reduced])

  const choose = (opt: Opt, value: string) => {
    setAddState((state) => (state.kind === "error" ? { kind: "idle" } : state))
    setChosen((previous) => {
      const next = { ...previous, [opt.id]: value }
      /* Zvolená velikost, která v nové barvě není k mání, se zruší. */
      for (const other of opts) {
        if (other.id === opt.id || other.kind !== "size" || !next[other.id]) continue
        const exists = (product.variants ?? []).some((variant) => {
          const own = optionsOf(variant)
          return (
            Object.entries(next).every(([id, v]) => v === undefined || own[id] === v) &&
            isPurchasable(variantAvailability(variant))
          )
        })
        if (!exists) next[other.id] = undefined
      }
      return next
    })
    if (opt.kind === "color") {
      setBurst((n) => n + 1)
      glitchTitle()
    }
  }

  /* ── druh výrobku (stejná pravidla jako dosavadní stránka) ── */
  const priceOnRequestFlag = isPriceOnRequest(meta)
  /* FOM: zakázky v e-shopu nejsou (lib/fom-shop.ts). */
  const isMadeToOrder = FOM_SHOP.madeToOrder && (Boolean(productionProfile?.enabled) || priceOnRequestFlag)

  /* ── nákup ─────────────────────────────────────────────── */
  const buyRef = useRef<HTMLDivElement>(null)
  const optsRef = useRef<HTMLDivElement>(null)
  const galleryRef = useRef<HTMLDivElement>(null)

  const askForMissing = () => {
    setMissingPing((n) => n + 1)
    const box = optsRef.current
    if (box && barOn) {
      const vh = document.documentElement.clientHeight
      scrollWithLenis(box, { offset: -Math.max(0, (vh - box.getBoundingClientRect().height) / 2), immediate: reduced })
    }
  }

  const fly = () => {
    if (reduced) return
    const img = galleryRef.current?.querySelector<HTMLImageElement>("figure img")
    const target = Array.from(document.querySelectorAll<HTMLElement>('[aria-controls="fom-cart"]')).find((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
    if (!img || !target) return
    const from = img.getBoundingClientRect()
    const to = target.getBoundingClientRect()
    const ghost = document.createElement("div")
    ghost.className = s.fly
    ghost.style.left = `${from.left + from.width / 2 - 35}px`
    ghost.style.top = `${from.top + from.height / 2 - 40}px`
    const copy = document.createElement("img")
    copy.src = img.currentSrc || img.src
    copy.alt = ""
    ghost.appendChild(copy)
    document.body.appendChild(ghost)
    const dx = to.left + to.width / 2 - (from.left + from.width / 2)
    const dy = to.top + to.height / 2 - (from.top + from.height / 2)
    ghost
      .animate(
        [
          { transform: "none", opacity: 1 },
          { transform: `translate(${dx}px, ${dy}px) scale(.25) rotate(-12deg)`, opacity: 0.4 },
        ],
        { duration: 800, easing: "cubic-bezier(.5,-.3,.7,1)", fill: "forwards" }
      )
      .finished.catch(() => undefined)
      .then(() => {
        ghost.remove()
        target.animate(
          [{ transform: "none" }, { transform: "scale(1.14) rotate(-3deg)", offset: 0.3 }, { transform: "none" }],
          { duration: 500, easing: "cubic-bezier(.16,1,.3,1)" }
        )
      })
  }

  /** true = kus je v košíku (host „Koupit hned“ podle toho jde do pokladny). */
  const handleAdd = async (): Promise<boolean> => {
    if (addState.kind === "adding") return false
    if (missing.length) {
      askForMissing()
      return false
    }
    if (!selectedVariant?.id) {
      setAddState({ kind: "error", message: "Tohle provedení teď není k mání — vyber prosím jiné." })
      return false
    }
    if (!inStock) return false
    window.clearTimeout(resetTimer.current)
    setAddState({ kind: "adding" })
    try {
      const result = await addToCart({
        variantId: selectedVariant.id,
        quantity,
        countryCode,
        /* Prázdný popis zakázky: košík pozná řádek jako zakázku a otevře
           zadání tam (stejně jako dosavadní stránka). */
        ...(isMadeToOrder ? { metadata: madeToOrderMetadata("") } : {}),
      })
      if (!result?.success) throw new Error(result?.message)
      setAddState({ kind: "added" })
      fly()
      resetTimer.current = window.setTimeout(() => setAddState({ kind: "idle" }), 1600)
      return true
    } catch (error) {
      setAddState({
        kind: "error",
        message: toCzechErrorMessage(error instanceof Error ? error.message : undefined),
      })
      return false
    }
  }

  const setHotState = (on: boolean) => {
    setHot(on)
    if (on) {
      setBurst((n) => n + 1)
      glitchTitle()
    }
  }

  /* ── vjezd, lišta dole, lepicí sloupce ─────────────────── */
  const [entered, setEntered] = useState(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => setEntered(true))
    return () => cancelAnimationFrame(id)
  }, [])
  const revealed = reduced || (go && entered)

  useEffect(() => {
    const el = buyRef.current
    if (!el) return
    const io = new IntersectionObserver(([entry]) => setBarOn(!entry.isIntersecting), { threshold: 0 })
    io.observe(el)
    return () => io.disconnect()
  }, [bundle])

  /* Sloupec vyšší než okno se lepí spodkem (prototyp `stickFit`) — výška
     jde do CSS (`--h`), okno počítá CSS přes `svh`. */
  const lftRef = useRef<HTMLElement>(null)
  const rgtRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const els = [lftRef.current, rgtRef.current].filter((el): el is HTMLElement => Boolean(el))
    const ro = new ResizeObserver(() => {
      els.forEach((el) => el.style.setProperty("--h", `${el.offsetHeight}px`))
    })
    els.forEach((el) => ro.observe(el))
    return () => ro.disconnect()
  }, [])

  /* ── texty a data levého sloupce ───────────────────────── */
  const title = bundle?.title || product.title || ""
  /* Dlouhý název (prototyp): první krátká fráze je velký nadpis („Mikina /
     s kapucí"), zbytek („hipster basic") jde do řádku štětcem pod ním. */
  const titleParts = titleLines(title)
  const titleRest = titleParts.slice(1).join(" ")
  const lines = titleLines(titleParts[0] ?? title, 9)
  const colorOpt = opts.find((opt) => opt.kind === "color")
  const colorValue = colorOpt ? chosen[colorOpt.id] : undefined
  const otherValues = opts
    .filter((opt) => opt.kind !== "color" && opt.values.length > 1)
    .map((opt) => chosen[opt.id])
    .filter(Boolean) as string[]
  const subtitle = product.subtitle?.trim()

  const description = product.description?.trim() || ""
  const words = description.split(/\s+/).filter(Boolean)
  const truncated = words.length > LEAD_WORDS
  const lead = truncated ? words.slice(0, LEAD_WORDS).join(" ") : description

  const metaWhy = Array.isArray(meta.highlights)
    ? (meta.highlights as unknown[]).filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
    : []
  const procItems = (blocks.proc?.items ?? [])
    .map((item, i) => ({ text: item.value?.trim() ?? "", path: `items.${i}.value` }))
    .filter((item) => item.text)
  const why: { text: string; path?: string }[] = metaWhy.length
    ? metaWhy.map((text) => ({ text }))
    : procItems.length
      ? procItems
      : WHY.map((text) => ({ text }))

  const faqRef = useRef<HTMLDivElement>(null)
  /* Tabulka velikostí je vlastní sekce pod popisem (index 1, hned za Detaily). */
  const sizeOpt = opts.find((opt) => opt.kind === "size" && opt.values.length > 1)
  const sizes = sizeOpt ? sizeChart(blocks.velikosti) : null
  const openSizes = () => {
    setFaqOpen(1)
    if (faqRef.current) scrollWithLenis(faqRef.current, { immediate: reduced })
  }

  const openDetails = () => {
    setFaqOpen(0)
    if (faqRef.current) scrollWithLenis(faqRef.current, { immediate: reduced })
  }

  const availabilityText = bundle ? (inStock ? "K dispozici" : "Na dotaz") : availabilityLabel[availability]

  /* ── fotky ─────────────────────────────────────────────── */
  const variantPhotos = useMemo(() => {
    const vm = (selectedVariant?.metadata ?? null) as Record<string, unknown> | null
    return Array.isArray(vm?.images) ? (vm.images as unknown[]).filter((u): u is string => typeof u === "string") : []
  }, [selectedVariant])
  const shots = useMemo<Shot[]>(() => {
    const list = (product.images ?? []).filter((image) => Boolean(image.url))
    const mainAt = list.findIndex((image) => image.url === product.thumbnail)
    const ordered = mainAt > 0 ? [list[mainAt], ...list.slice(0, mainAt), ...list.slice(mainAt + 1)] : list
    const urls = [...variantPhotos, ...ordered.map((image) => image.url)]
    if (!urls.length && product.thumbnail) urls.push(product.thumbnail)
    const variantName = [colorValue, ...otherValues].filter(Boolean).join(", ").toLowerCase()
    return Array.from(new Set(urls)).map((url, i) => ({
      url,
      cut: looksCutOut(url),
      alt: `${product.title}${variantName ? `, ${variantName}` : ""}${i ? ` — fotka ${i + 1}` : ""}`,
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product.images, product.thumbnail, product.title, variantPhotos])
  const word = (title.split(/\s+/)[0] || "FoM").toLocaleUpperCase("cs")
  const detailNote = typeof meta.detail_note === "string" ? meta.detail_note.trim() || null : null

  const lastLine = lines[lines.length - 1]
  const lastSpace = lastLine.lastIndexOf(" ")

  return (
    <div className={s.pdp} data-in={revealed || undefined} style={EDGES as CSSProperties}>
      <div className={s.cols}>
        {/* LEVÝ SLOUPEC — co to je */}
        <aside className={s.lft} ref={lftRef} aria-label="O výrobku">
          <nav className={s.crumbs} aria-label="Drobečková navigace">
            <LocalizedClientLink href="/">
              <span {...main.ed("drobky.domu")}>{main.t("drobky.domu", "Domů")}</span>
            </LocalizedClientLink>
            <i aria-hidden="true">/</i>
            <LocalizedClientLink href="/store">
              <span {...main.ed("drobky.eshop")}>{main.t("drobky.eshop", "E-shop")}</span>
            </LocalizedClientLink>
            {category && (
              <>
                <i aria-hidden="true">/</i>
                <LocalizedClientLink href={`/store?k=${encodeURIComponent(category.handle)}`}>
                  {category.name}
                </LocalizedClientLink>
              </>
            )}
          </nav>

          <p className={s.kick}>
            {category?.name ?? main.t("drobky.eshop", "E-shop")}
            <span className={s.st} data-state={bundle ? (inStock ? "in-stock" : "sold-out") : availability}>
              {availabilityText}
            </span>
          </p>

          <h1 className={s.title} ref={titleRef}>
            {lines.map((line, i) => (
              <span className={s.ln} key={`${line}-${i}`}>
                <span>
                  {i === lines.length - 1 ? (
                    <>
                      {lastSpace > 0 ? `${line.slice(0, lastSpace)} ` : ""}
                      <span className={s.u}>
                        {lastSpace > 0 ? line.slice(lastSpace + 1) : line}
                        <svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
                          <path pathLength={1} d="M2 7 C 20 3, 45 9, 62 5 S 90 4, 98 6" />
                        </svg>
                      </span>
                    </>
                  ) : (
                    line
                  )}
                </span>
              </span>
            ))}
          </h1>

          {(colorValue || otherValues.length > 0 || subtitle || titleRest) && (
            <p className={s.variant}>
              {titleRest &&
                `${titleRest}${colorValue || otherValues.length > 0 || subtitle ? " · " : ""}`}
              {colorValue ? (
                <>
                  {otherValues.length > 0 && `${otherValues.join(" · ")} · `}
                  <b>{colorValue.toLocaleLowerCase("cs")}</b>
                </>
              ) : otherValues.length ? (
                <b>{otherValues.join(" · ")}</b>
              ) : (
                <b>{subtitle}</b>
              )}
            </p>
          )}

          {lead && (
            <p className={s.desc}>
              {lead}
              {truncated && (
                <>
                  {"… "}
                  <button type="button" className={s.more} onClick={openDetails}>
                    více
                  </button>
                </>
              )}
            </p>
          )}

          {rating.count > 0 && (
            <p className={s.rating}>
              <Stars value={rating.average} className={s.stars} />
              <span aria-label={`Hodnocení ${rating.average.toLocaleString("cs-CZ", { maximumFractionDigits: 1 })} z 5`}>
                {rating.average.toLocaleString("cs-CZ", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
              </span>
              <a href="#recenze">{withCount(rating.count, "recenze", "recenze", "recenzí")}</a>
            </p>
          )}

          <ul className={s.why}>
            {why.map((line, i) => (
              <li key={`${line.text}-${i}`} {...(line.path ? editable(blocks.proc, line.path) : {})}>
                {line.text}
              </li>
            ))}
          </ul>

          <div ref={faqRef} className={s.faqWrap}>
            <Faq
              product={product}
              categoryHandles={categoryHandles}
              fullDescription={truncated ? description : null}
              madeToOrder={isMadeToOrder || (FOM_SHOP.madeToOrder && Boolean(meta.made_to_order))}
              open={faqOpen}
              onOpen={setFaqOpen}
              block={blocks.faq}
              shippingBlock={blocks.doprava}
              sizes={sizes}
              currentSize={sizeOpt ? chosen[sizeOpt.id] : undefined}
              sizeBlock={blocks.velikosti}
            />
          </div>
        </aside>

        {/* PROSTŘEDNÍ SLOUPEC — galerie */}
        <div className={s.middle} ref={galleryRef}>
          <Gallery
            shots={shots}
            word={word}
            revealed={revealed}
            hot={hot}
            burst={burst}
            block={blocks.galerie}
            detailNote={detailNote}
          />
        </div>

        {/* PRAVÝ SLOUPEC — detail a nákup */}
        <aside className={s.rgt} ref={rgtRef} aria-labelledby="fom-product-detail">
          <BuyBox
            {...props}
            opts={opts}
            chosen={chosen}
            choose={choose}
            valueState={valueState}
            selectedVariant={selectedVariant}
            missing={missing}
            missingPing={missingPing}
            availability={availability}
            inStock={inStock}
            quantity={quantity}
            maxQuantity={maxQuantity}
            setQuantity={setQuantity}
            addState={addState}
            onAdd={handleAdd}
            onHot={setHotState}
            onMissing={askForMissing}
            buyRef={buyRef}
            optsRef={optsRef}
            isMadeToOrder={isMadeToOrder}
            priceOnRequestFlag={priceOnRequestFlag}
            priceInfo={priceInfo}
            onSizeChart={openSizes}
          />
        </aside>
      </div>

      {!bundle && (
        <div className={s.mbar} data-on={barOn || undefined} aria-hidden={!barOn}>
          <div>
            <small>{title}</small>
            <b>{priceInfo.label}</b>
          </div>
          <button
            type="button"
            tabIndex={barOn ? 0 : -1}
            onClick={() => void handleAdd()}
            disabled={addState.kind === "adding" || (!inStock && !missing.length)}
          >
            {addState.kind === "added"
              ? copyOf(blocks.nakup).t("pridano", "Přidáno")
              : copyOf(blocks.nakup).t("pridat", "Do košíku")}
          </button>
        </div>
      )}

    </div>
  )
}

