"use client"

/*
 * Karta výrobku e-shopu FoM — port `card()` z prototypu 04-eshop.
 *
 * Natržený barevný podklad s betonem a velkou číslicí, výřez výrobku (nebo
 * ilustrace, když fotka chybí) s glitchem při najetí, štítek, cenovka-lístek;
 * pod tím kategorie + dostupnost, název, popis, barevné tečky a řádek nákupu
 * (velikost + „Do košíku").
 *
 * Logika obchodu zůstává ze stávající karty (`modules/store/Shop`):
 * - rychlé přidání jen tam, kde je jasné, co se přidá — varianta se určí
 *   z velikosti (a barvy, má-li produkt víc barev; tečky jsou pak volba);
 *   zakázka, cena po domluvě, vyprodané a nejednoznačné varianty vedou na detail;
 * - sleva podle § 12a ZOS proti nejnižší ceně za 30 dní (`usePriceReference`),
 *   bez reference žádný štítek slevy;
 * - kus s vadou, zakázka (bez 14denní lhůty na vrácení), poukaz „od", cena po domluvě.
 */
import { editable } from "@c3studium/valecms/edit"
import { addToCart } from "@lib/data/cart"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import {
  isPurchasable,
  maxPurchasableQuantity,
  variantAvailability,
} from "@lib/util/availability"
import {
  clearanceInfo,
  discountFromReference,
  getProductPrice,
} from "@lib/util/get-product-price"
import { MADE_TO_ORDER_NO_RETURN_SHORT, madeToOrderBadgeText } from "@lib/util/made-to-order"
import { convertToLocale } from "@lib/util/money"
import { isPriceOnRequest } from "@lib/util/price-on-request"
import { itemFieldPath, itemText, type CopyBlock } from "@lib/util/site-copy"
import { isCustomAmountVoucher, voucherConfig, voucherFromLabel } from "@lib/util/voucher-amount"
import type { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { CartIcon } from "@modules/layout/FomChrome/icons"
import { usePriceReference } from "@modules/products/ProductPage/product/details/Cta/Price/use-price-reference"
import Image from "next/image"
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { fold, STOCK_DOT_OK, STOCK_LABEL, type ProductView } from "../catalogue"
import { tornNote } from "../torn"
import { ProductIcon } from "./icons"
import s from "./style.module.scss"

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ")

/* Šířka karty: 4 sloupce vedle filtrů (≥1200), 3 (≥900), 2, na nejužším telefonu 1. */
const IMAGE_SIZES = "(min-width: 1200px) 20vw, (min-width: 900px) 27vw, (min-width: 380px) 48vw, 92vw"

const OK_MS = 1600
const ERR_MS = 2600

const TONE_CLASS: Record<ProductView["tone"], string> = {
  acid: s.toneAcid,
  paper: s.tonePaper,
  dark: s.toneDark,
  stone: s.toneStone,
  ball: s.toneBall,
  sand: s.toneSand,
}

type AddState = "idle" | "adding" | "ok" | "error"

const optionValue = (variant: HttpTypes.StoreProductVariant, optionId: string | null) =>
  optionId ? variant.options?.find((o) => o.option_id === optionId)?.value ?? null : null

const buyable = (variant?: HttpTypes.StoreProductVariant | null) =>
  Boolean(variant) && maxPurchasableQuantity(variant) > 0 && isPurchasable(variantAvailability(variant))

/*
 * Podržení polohy po přidání (z původní karty, 16. 11. 2026): Safari na iPhonu
 * po serverové akci občas odroluje; když stránka bez dotyku uskočí o víc než
 * 150 px, vrátí se. Dotyk, kolečko nebo klávesa hlídání ukončí.
 */
const holdScrollAfterAdd = () => {
  const startY = window.scrollY
  let stopped = false
  const stop = () => {
    stopped = true
    window.removeEventListener("touchstart", stop)
    window.removeEventListener("wheel", stop)
    window.removeEventListener("keydown", stop)
  }
  window.addEventListener("touchstart", stop, { passive: true })
  window.addEventListener("wheel", stop, { passive: true })
  window.addEventListener("keydown", stop)
  const until = performance.now() + 4000
  const check = () => {
    if (stopped) return
    if (Math.abs(window.scrollY - startY) > 150) scrollWithLenis(startY, { immediate: true })
    if (performance.now() < until) window.requestAnimationFrame(check)
    else stop()
  }
  window.requestAnimationFrame(check)
}

/** Viditelné tlačítko košíku v chromu (hlavička nebo spodní lišta telefonu). */
const cartTarget = (): HTMLElement | null => {
  const all = Array.from(document.querySelectorAll<HTMLElement>('[aria-controls="fom-cart"]'))
  return (
    all.find((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < document.documentElement.clientHeight
    }) ?? null
  )
}

export type CardProps = {
  product: HttpTypes.StoreProduct
  view: ProductView
  countryCode: string
  /** Blok `eshop.vypis` — popisky tlačítek a cenovky. */
  texts?: CopyBlock
  /** Pořadí ve výpisu (zpoždění vjezdu jako v prototypu). */
  index: number
  /** `observe` = vjede při vstupu do obrazu (první výpis), `now` = hned (po změně filtru). */
  reveal: "observe" | "now"
  onRevealed?: () => void
  priority?: boolean
}

function ProductCard({ product, view, countryCode, texts, index, reveal, onRevealed, priority }: CardProps) {
  useEditRerender()
  const reduced = useSiteReducedMotion()
  const rootRef = useRef<HTMLElement>(null)
  const mediaRef = useRef<HTMLAnchorElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const timer = useRef(0)
  const [shown, setShown] = useState(false)
  const [state, setState] = useState<AddState>("idle")
  /* Kostra karty: dokud nedorazí hlavní obrázek, třpytí se podklad (klient 17. 12. 2026). */
  const [loaded, setLoaded] = useState(!view.image)
  const onMainLoad = useCallback(() => setLoaded(true), [])
  useEffect(() => {
    if (loaded) return
    const fallback = window.setTimeout(() => setLoaded(true), 8000)
    return () => window.clearTimeout(fallback)
  }, [loaded])

  const t = (label: string, fallback: string) => itemText(texts, label, fallback)
  const ed = (label: string) => {
    const path = itemFieldPath(texts, label)
    return path ? editable(texts, path) : {}
  }

  /* ── vjezd ──────────────────────────────────────────────────────────────── */
  useEffect(() => {
    if (reduced) {
      setShown(true)
      return
    }
    if (reveal === "now") {
      let b = 0
      const a = requestAnimationFrame(() => {
        b = requestAnimationFrame(() => setShown(true))
      })
      return () => {
        cancelAnimationFrame(a)
        cancelAnimationFrame(b)
      }
    }
    const el = rootRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setShown(true)
          onRevealed?.()
          io.disconnect()
        }
      },
      { threshold: 0.15 }
    )
    io.observe(el)
    return () => io.disconnect()
    // Jen při připojení — karta vjíždí jednou.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => () => window.clearTimeout(timer.current), [])

  /* ── cena a stavy ───────────────────────────────────────────────────────── */
  const meta = (product.metadata ?? null) as Record<string, unknown> | null
  const { cheapestPrice, clearance, priceOnRequest, voucher } = useMemo(() => {
    let cheapest: ReturnType<typeof getProductPrice>["cheapestPrice"] = null
    try {
      cheapest = getProductPrice({ product }).cheapestPrice
    } catch {
      cheapest = null
    }
    return {
      cheapestPrice: cheapest,
      clearance: clearanceInfo(product),
      priceOnRequest: isPriceOnRequest(meta),
      voucher: isCustomAmountVoucher(meta),
    }
  }, [product, meta])

  const hasSale = cheapestPrice?.price_type === "sale" && !clearance
  const reference = usePriceReference(hasSale ? cheapestPrice?.variant_id : undefined, cheapestPrice?.currency_code)
  const lowest30d = reference.status === "ready" ? reference.reference.lowest_30d : null
  const salePercent = hasSale ? discountFromReference(cheapestPrice?.calculated_price_number, lowest30d) : null
  const saleName =
    reference.status === "ready"
      ? (reference.reference as { sale_name?: string | null }).sale_name?.trim() || null
      : null
  const saleWord = saleName && /v[ýy]prodej/i.test(saleName) ? "Výprodej" : "Sleva"

  const priceText = voucher
    ? voucherFromLabel(voucherConfig(meta))
    : priceOnRequest
      ? "Cena po domluvě"
      : cheapestPrice?.calculated_price || "Cena na dotaz"
  const priceSmallKey = voucher || view.priceFrom ? "cena.od" : "cena"
  const priceSmall = priceSmallKey === "cena.od" ? t("cena.od", "od") : t("cena", "cena")

  /* ── výběr varianty ─────────────────────────────────────────────────────── */
  const variants = useMemo(() => product.variants ?? [], [product.variants])
  const pickers = Boolean(view.sizeOptionId || view.colorOptionId)

  /* Dá se z velikosti (a barvy) jednoznačně určit varianta? */
  const decidable = useMemo(() => {
    if (variants.length === 1) return true
    if (!pickers) return false
    const keys = new Set(
      variants.map((v) => `${optionValue(v, view.sizeOptionId) ?? ""}|${fold(optionValue(v, view.colorOptionId) ?? "")}`)
    )
    return keys.size === variants.length
  }, [variants, pickers, view.sizeOptionId, view.colorOptionId])

  const resolve = useCallback(
    (size: string | null, color: string | null) => {
      if (variants.length === 1) return variants[0]
      return (
        variants.find(
          (v) =>
            (!view.sizeOptionId || optionValue(v, view.sizeOptionId) === size) &&
            (!view.colorOptionId || fold(optionValue(v, view.colorOptionId) ?? "") === color)
        ) ?? null
      )
    },
    [variants, view.sizeOptionId, view.colorOptionId]
  )

  const [color, setColor] = useState<string | null>(() => {
    if (!view.colorOptionId) return null
    return view.colors.find((c) => variants.some((v) => fold(optionValue(v, view.colorOptionId) ?? "") === c.key && buyable(v)))?.key ?? view.colors[0]?.key ?? null
  })
  const [size, setSize] = useState<string | null>(() => {
    if (!view.sizeOptionId) return null
    const ok = (sz: string) => view.sizes.some((x) => x === sz) && buyable(resolve(sz, color))
    if (ok("M")) return "M"
    return view.sizes.find(ok) ?? (view.sizes.includes("M") ? "M" : view.sizes[0] ?? null)
  })

  const variant = decidable ? resolve(size, color) : null
  const canBuy = buyable(variant)
  const blocked = view.madeToOrder || priceOnRequest || view.stock === "prodano" || !variants.length || !decidable

  const handleAdd = useCallback(async () => {
    if (!variant?.id || state === "adding") return
    window.clearTimeout(timer.current)
    setState("adding")
    holdScrollAfterAdd()
    if (!reduced) fly(mediaRef.current, view.tone)
    try {
      const result = await addToCart({ variantId: variant.id, quantity: 1, countryCode })
      if (!result?.success) throw new Error(result?.message)
      setState("ok")
      timer.current = window.setTimeout(() => setState("idle"), OK_MS)
    } catch {
      setState("error")
      timer.current = window.setTimeout(() => setState("idle"), ERR_MS)
    }
  }, [variant, state, reduced, countryCode, view.tone])

  /* ── vykreslení ─────────────────────────────────────────────────────────── */
  const href = `/products/${view.handle}`
  const n = Number(view.n) || index + 1
  const style = { "--dl": `${(index % 3) * 0.08 + Math.floor(index / 3) * 0.05}s` } as CSSProperties
  const mediaStyle = { "--tear": tornNote(n * 13 + 3, 2.4, 7) } as CSSProperties
  const tagStyle = { "--nc": tornNote(n * 7 + 1) } as CSSProperties
  const stockClass =
    view.stock === "skladem" ? s.stOk : view.stock === "prodano" ? s.stOut : s.stWait

  const pic = view.image ? (
    view.photo ? null : (
      <>
        <Image className={s.cut} src={view.image} alt="" fill sizes={IMAGE_SIZES} priority={priority} data-main onLoad={onMainLoad} />
        <Image className={cx(s.cut, s.gl)} src={view.image} alt="" fill sizes={IMAGE_SIZES} />
        <Image className={cx(s.cut, s.gl, s.glY)} src={view.image} alt="" fill sizes={IMAGE_SIZES} />
      </>
    )
  ) : (
    <>
      <ProductIcon icon={view.icon} className={s.icon} />
      <ProductIcon icon={view.icon} className={cx(s.icon, s.gl)} />
      <ProductIcon icon={view.icon} className={cx(s.icon, s.gl, s.glY)} />
    </>
  )

  const addLabel =
    state === "ok"
      ? t("pridano", "Přidáno")
      : state === "error"
        ? t("chyba", "Nepovedlo se, zkus znovu")
        : !canBuy
          ? STOCK_LABEL.prodano
          : t("do.kosiku", "Do košíku")
  const addLabelKey = state === "ok" ? "pridano" : state === "error" ? "chyba" : canBuy ? "do.kosiku" : null

  return (
    <article
      ref={rootRef}
      className={cx(s.card, shown && s.in)}
      style={style}
      data-fom-card=""
      aria-labelledby={`fom-card-${view.id}`}
    >
      <LocalizedClientLink
        ref={mediaRef}
        href={href}
        className={cx(s.media, TONE_CLASS[view.tone], view.tone === "dark" && s.dk)}
        style={mediaStyle}
        data-loading={loaded ? undefined : true}
        aria-label={view.title}
        tabIndex={-1}
      >
        <i className={s.sh} aria-hidden="true" />
        <span className={s.bgp} data-n={view.n} aria-hidden="true">
          <i className={s.skel} />
          {view.image && view.photo && (
            <span className={s.photo}>
              <Image src={view.image} alt="" fill sizes={IMAGE_SIZES} priority={priority} data-main onLoad={onMainLoad} />
            </span>
          )}
        </span>
        <span className={s.pic} aria-hidden="true">
          {pic}
        </span>

        <span className={s.badges}>
          {view.badge && <span className={cx(s.badge, view.badge.yellow && s.badgeY)}>{view.badge.text}</span>}
          {salePercent != null && (
            <span className={cx(s.badge, s.badgeY)}>
              {saleWord} −{salePercent} %
            </span>
          )}
          {clearance && (
            <span className={s.badge} title={clearance.damage ?? "Kus s vadou"}>
              Kus s vadou
            </span>
          )}
          {view.madeToOrder && (
            <span className={cx(s.badge, s.badgeMade)} title={madeToOrderBadgeText()}>
              Na zakázku
              <small> · {MADE_TO_ORDER_NO_RETURN_SHORT}</small>
            </span>
          )}
        </span>

        <span className={cx(s.ptag, salePercent != null && s.ptagSale)} style={tagStyle}>
          <small {...ed(priceSmallKey)}>{priceSmall}</small>
          {salePercent != null && lowest30d != null && (
            <del className={s.was}>
              {convertToLocale({ amount: lowest30d, currency_code: cheapestPrice?.currency_code ?? "czk" })}
            </del>
          )}
          <b>{priceText}</b>
          {clearance && cheapestPrice?.calculated_price && (
            <small className={s.note}>{clearance.damage ? "Cena kusu s uvedenou vadou" : "Cena kusu s vadou"}</small>
          )}
        </span>
      </LocalizedClientLink>

      <div className={s.info} data-bg-keep="">
        <p className={s.k}>
          {view.categoryName && <span>{view.categoryName}</span>}
          <span
            className={cx(s.st, stockClass)}
            style={view.stock === "skladem" ? ({ "--st": STOCK_DOT_OK } as CSSProperties) : undefined}
          >
            {STOCK_LABEL[view.stock]}
          </span>
        </p>
        <h3 className={s.title} id={`fom-card-${view.id}`}>
          <LocalizedClientLink href={href}>{view.title}</LocalizedClientLink>
        </h3>
        {(clearance?.damage || view.description) && (
          <p className={s.d}>{clearance?.damage ? `Vada: ${clearance.damage}` : view.description}</p>
        )}

        {view.colors.length > 0 &&
          (view.colorOptionId && !blocked ? (
            <div className={s.dots} role="group" aria-label={t("barva", "Barva")}>
              {view.colors.map((c) => {
                const any = variants.some(
                  (v) => fold(optionValue(v, view.colorOptionId) ?? "") === c.key && buyable(v)
                )
                return (
                  <button
                    key={c.key}
                    type="button"
                    className={cx(s.dot, s.dotBtn)}
                    style={{ "--c": c.hex ?? undefined } as CSSProperties}
                    aria-pressed={color === c.key}
                    aria-label={c.label}
                    title={c.label}
                    disabled={!any}
                    onClick={() => setColor(c.key)}
                  />
                )
              })}
            </div>
          ) : (
            <div className={s.dots} role="img" aria-label={`Barvy: ${view.colors.map((c) => c.label).join(", ")}`}>
              {view.colors.map((c) => (
                <i key={c.key} className={s.dot} style={{ "--c": c.hex ?? undefined } as CSSProperties} title={c.label} />
              ))}
            </div>
          ))}

        <div className={s.buyrow}>
          {!blocked && (
            <div className={s.psz} role="group" aria-label={t("velikost", "Velikost")}>
              {view.sizeOptionId ? (
                view.sizes.map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    aria-pressed={sz === size}
                    disabled={!buyable(resolve(sz, color))}
                    onClick={() => setSize(sz)}
                  >
                    {sz}
                  </button>
                ))
              ) : (
                <span className={s.uni} {...ed("univerzalni")}>
                  {t("univerzalni", "Univerzální")}
                </span>
              )}
            </div>
          )}

          {blocked ? (
            <LocalizedClientLink href={href} className={cx(s.add, s.addLink)}>
              <span {...ed(view.madeToOrder || priceOnRequest ? "detail" : "vybrat")}>
                {view.madeToOrder || priceOnRequest || view.stock === "prodano"
                  ? t("detail", "Zobrazit detail")
                  : t("vybrat", "Vybrat provedení")}
              </span>
              <svg viewBox="0 0 22 12" aria-hidden="true">
                <path d="M0 6h20M15 1l5 5-5 5" />
              </svg>
            </LocalizedClientLink>
          ) : (
            <button
              ref={buttonRef}
              type="button"
              className={cx(s.add, state === "ok" && s.ok, state === "error" && s.err)}
              disabled={!canBuy || state === "adding"}
              aria-busy={state === "adding" || undefined}
              aria-label={canBuy ? `${t("do.kosiku", "Do košíku")}: ${view.title}${size ? `, ${size}` : ""}` : undefined}
              onClick={handleAdd}
            >
              <span className={s.plus} aria-hidden="true">
                {state === "ok" ? "✓" : "+"}
              </span>
              {/* Jen telefon na šířku (tlačítko na fotce); jinde skrytá. */}
              <CartIcon className={s.cartIc} />
              <span {...(addLabelKey ? ed(addLabelKey) : {})} aria-live="polite">
                {addLabel}
              </span>
            </button>
          )}
        </div>
      </div>
    </article>
  )
}

/* ── let do košíku (prototyp: `.fly`) ─────────────────────────────────────── */
function fly(media: HTMLElement | null, tone: ProductView["tone"]) {
  const target = cartTarget()
  if (!media || !target) return
  const m = media.getBoundingClientRect()
  const c = target.getBoundingClientRect()
  const el = document.createElement("div")
  el.className = cx(s.fly, TONE_CLASS[tone])
  el.style.left = `${m.left + m.width / 2 - 35}px`
  el.style.top = `${m.top + m.height / 2 - 40}px`
  el.style.setProperty("--nc", tornNote(5))
  const main = media.querySelector("[data-main]") ?? media.querySelector("svg")
  if (main) el.appendChild(main.cloneNode(true))
  document.body.appendChild(el)
  const dx = c.left + c.width / 2 - (m.left + m.width / 2)
  const dy = c.top + c.height / 2 - (m.top + m.height / 2)
  const anim = el.animate(
    [
      { transform: "none", opacity: 1 },
      { transform: `translate(${dx}px, ${dy}px) scale(.25) rotate(-12deg)`, opacity: 0.4 },
    ],
    { duration: 800, easing: "cubic-bezier(.5,-.3,.7,1)", fill: "forwards" }
  )
  anim.onfinish = () => {
    el.remove()
    target.animate(
      [{ transform: "none" }, { transform: "scale(1.14) rotate(-3deg)", offset: 0.3 }, { transform: "none" }],
      { duration: 500, easing: "cubic-bezier(.16,1,.3,1)" }
    )
  }
}

export default memo(ProductCard)
