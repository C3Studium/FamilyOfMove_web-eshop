"use client"

import {
  clearanceInfo,
  discountFromReference,
  getProductPrice,
} from "@lib/util/get-product-price"
import { COMMISSION_CATEGORY_HANDLE } from "@lib/util/commission"
import {
  MADE_TO_ORDER_NO_RETURN_SHORT,
  madeToOrderBadgeText,
} from "@lib/util/made-to-order"
import { convertToLocale } from "@lib/util/money"
import { isPriceOnRequest } from "@lib/util/price-on-request"
import { usePriceReference } from "@modules/products/ProductPage/product/details/Cta/Price/use-price-reference"
import type { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { motion, type Variants } from "framer-motion"
import Image from "next/image"
import { useParams } from "next/navigation"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import styles from "./style.module.scss"
import { addToCart } from "@lib/data/cart"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"

/*
 * Podržení polohy po „Přidat do košíku" v obchodě (16. 11. 2026, vývojář:
 * „na iPhonu mě přidání z obchodu odroluje dolů, na stránce výrobku ne").
 *
 * Příčinu se nepodařilo zachytit: v Chromiu (i v simulaci iPhonu, 45 kusů,
 * přidání hluboko ve výpisu) poloha drží; děje se jen v Safari na iPhonu,
 * kam se inspektor nepřipojil. Pojistka proto hlídá výsledek: chvíli po
 * přidání (4 s — serverová akce na mobilní síti + překreslení + košík),
 * když stránka bez dotyku člověka uskočí o víc než 150 px, vrátí ji zpět.
 * Jakýkoli dotyk, kolečko nebo klávesa hlídání ukončí — rolování člověka
 * se nikdy nepřebíjí.
 */
const holdScrollAfterAdd = () => {
  if (typeof window === "undefined") return () => {}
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
    if (Math.abs(window.scrollY - startY) > 150) {
      scrollWithLenis(startY, { immediate: true })
    }
    if (performance.now() < until) window.requestAnimationFrame(check)
    else stop()
  }
  window.requestAnimationFrame(check)
  return stop
}

import Cart from "@modules/common/icons/cart"
import WishlistToggle from "@modules/products/components/wishlist-toggle"
import {
  isCustomAmountVoucher,
  voucherConfig,
  voucherFromLabel,
} from "@lib/util/voucher-amount"
import {
  availabilityLabel,
  hasEmptyShelf,
  isPurchasable,
  maxPurchasableQuantity,
  productAvailability,
} from "@lib/util/availability"
import { easeReveal } from "@lib/motion-tokens"
import { usePlainShop } from "@modules/common/components/plain-shop"

type ProductCardProps = {
  product: HttpTypes.StoreProduct
  priority?: boolean
  /** Cíl odkazu karty (bez kódu země) — v režimu výběru stránka produktu
      úpravy objednávky. Výchozí je běžná stránka produktu. */
  href?: string
  /** Bez košíku a oblíbených — režim výběru do úpravy objednávky nic nekupuje
      a do skutečného košíku sahat nesmí. */
  hideActions?: boolean
  /**
   * Záložní texty z bloku `obchod.katalog` (`karta.druh`, `karta.popis`) —
   * jen pro výrobek bez druhu/kategorie a bez popisu. Vada u kusu z výprodeje
   * je vždy z kódu: cena na kartě je cena kusu s tou vadou.
   */
  fallbackType?: string
  fallbackDescription?: string
  /** Zmenšená karta pro hledání v liště: fotka bere zbylou výšku buňky,
      popis jeden řádek, bez pilulky „Zobrazit detail". Jinak tatáž karta. */
  compact?: boolean
}

/** A card is rendered once per product in the grid, so every object here is hoisted: an inline
    literal would allocate — and make framer-motion re-diff the animation — once per card, per
    render of the grid. Identical values to before; only their lifetime changed. */
const cardInitial = { opacity: 0, y: 24 }
const cardInView = { opacity: 1, y: 0 }
const cardViewport = { once: true, margin: "-8%" } as const
const cardTransition = { duration: 0.6, ease: easeReveal }
const cardExit = { opacity: 0, scale: 0.985, transition: { duration: 0.25 } }

const NEW_FOR_MS = 30 * 86400000

/* Jak dlouho tlačítko drží „V košíku", než se vrátí do klidu. Stejná míra
   jako na stránce produktu, ať se ta samá akce chová na obou místech stejně. */
const ADDED_FOR_MS = 4000

/* Re-derived, not patched. ProductGrid moved to `repeat(auto-fill, minmax(min(100%,
   clamp(16rem, 19vw, 20rem)), 1fr))`, so the column count is no longer a breakpoint at all —
   it is whatever fits — and the old 1520/1101/701 stops matched no CSS stop of this route
   (between 1500 and 1520 the browser pulled a 28vw source into a 20vw slot).
   Measured slot width across the sweep, not estimated:
     540 → 92.6vw (1 col) · 600 → 45.7 · 700 → 46.3 · 800 → 46.0 (2 cols)
     900 → 30.3 · 1024 → 30.4 · 1100 → 30.5 (3 cols) · 1199 → 22.5 (4, rail folded away)
     1200 → 23.07 · 1512 → 23.07 · 1730 → 23.17 · 1866 → 23.32 (3 cols beside the rail)
     1900 → 17.3 (4 cols) · 1921+ → 19.57, because the ramp lifts the 20rem column floor and
     the fourth column drops back out — 2552 → 499px.
   Each declared stop is a real CSS stop of this route (1921 = the ramp, 1200 = where the rail
   comes back, 900 and 600 = sm and v(md)) and sits at or above the width where the slot
   narrows, so any mismatch over-fetches by one step instead of dropping a low-res source into
   a wide slot. The vw figures carry ~3 % headroom over the measurement for the same reason;
   Next's device ladder is coarse enough that it costs nothing. */
const IMAGE_SIZES =
  "(min-width: 1921px) 21vw, (min-width: 1200px) 24vw, (min-width: 900px) 32vw, (min-width: 600px) 48vw, 94vw"

const imageAnim: Variants = {
  initial: {
    opacity: 0,
    scale: 1.045,
    filter: "blur(4px)",
    transition: {
      duration: 0.4,
      ease: [0.4, 0, 1, 1],
    },
  },
  hover: {
    opacity: 1,
    scale: 1,
    filter: "blur(0px)",
    transition: {
      duration: 0.62,
      ease: [0.16, 1, 0.3, 1],
    },
  },
}

/* The wipe used to be written here as `inset(0px 0px 0px 102px)` — 146 pill width − 32 icon
   − 2×6 inset, three numbers copied out of the stylesheet. Once those three are clamped the
   copy is wrong at every width but one, and clamping them into the keyframe is not an option
   either: framer needs both sides of an interpolation to be the same shape of expression, and
   `inset(… calc(…))` against `inset(… 0px)` stops interpolating and jumps.
   So the geometry stays in CSS (--discover-clip-k multiplies width − height there) and the only
   thing that travels through framer is that bare 1 → 0. Same shape on both sides, and the
   distance is re-derived by the browser at every viewport.
   `x` is a percentage of the pill's own width for the same reason: 6px was 4% of 146. */
const buttonAnim: Variants = {
  initial: {
    opacity: 0,
    "--discover-clip-k": 1,
    x: "4%",
    transition: {
      opacity: { duration: 0.14, ease: "easeOut" },
      "--discover-clip-k": { duration: 0.28, ease: [0.76, 0, 0.24, 1] },
      x: { duration: 0.24, ease: [0.76, 0, 0.24, 1] },
    },
  },
  hover: {
    opacity: 1,
    "--discover-clip-k": 0,
    x: "0%",
    transition: {
      opacity: { delay: 0.18, duration: 0.24, ease: "easeOut" },
      "--discover-clip-k": {
        delay: 0.18,
        duration: 0.62,
        ease: [0.16, 1, 0.3, 1],
      },
      x: { delay: 0.18, duration: 0.45, ease: [0.16, 1, 0.3, 1] },
    },
  },
}

function ProductCard({
  product,
  priority = false,
  href,
  hideActions = false,
  fallbackType = "Výrobky",
  fallbackDescription = "Ručně vyrobený originál z provozovny.",
  compact = false,
}: ProductCardProps) {
  const [isInteracting, setIsInteracting] = useState(false)
  const [addState, setAddState] = useState<
    "idle" | "adding" | "added" | "error"
  >("idle")
  const resetTimer = useRef<number | undefined>(undefined)
  const { countryCode } = useParams() as { countryCode?: string }

  /* Mřížka karty odmontuje při každé změně filtru; časovač by doběhl do
     nesmontované komponenty. */
  useEffect(() => () => window.clearTimeout(resetTimer.current), [])

  /* Hovering flips `isInteracting`, which re-renders the card. Deriving price, availability and
     the image pair cost that work again on every pointer in/out; they depend only on the product,
     so they are computed once instead. */
  const {
    cheapestPrice,
    primaryImage,
    secondaryImage,
    isNew,
    hasSale,
    availability,
    clearance,
    isMadeToOrder,
    priceOnRequest,
  } = useMemo(() => {
    const { cheapestPrice } = getProductPrice({ product })
    const primaryImage =
      product.thumbnail || product.images?.[0]?.url || "/assets/placeholder.svg"

    return {
      cheapestPrice,
      primaryImage,
      secondaryImage: product.images?.find(
        (image) => image.url && image.url !== primaryImage
      )?.url,
      isNew: Boolean(
        product.created_at &&
          new Date(product.created_at).getTime() > Date.now() - NEW_FOR_MS
      ),
      hasSale: cheapestPrice?.price_type === "sale",
      availability: productAvailability(product),
      clearance: clearanceInfo(product),
      /* Zakázka = zapnutý profil výroby (zrcadlí se do `metadata.made_to_order`,
         který výpis obchodu nese přes `+metadata`) nebo kategorie Zakázková
         výroba — stejné dva signály jako v košíku (`lib/util/commission`). */
      isMadeToOrder:
        (product.metadata as Record<string, unknown> | null)?.made_to_order === true ||
        (product.categories ?? []).some(
          (category) => category?.handle === COMMISSION_CATEGORY_HANDLE
        ),
      /* „Cena po domluvě" — karta neukáže cenu ani košík; detail vede na
         poptávku (lib/util/price-on-request). */
      priceOnRequest: isPriceOnRequest(
        product.metadata as Record<string, unknown> | null | undefined
      ),
    }
  }, [product])

  /* § 12a ZOS: sleva se na kartě ukazuje proti nejnižší ceně za 30 dní před
     slevou, ne proti běžné ceně. Dotaz jde dávkou za celou mřížku
     (`usePriceReference`). Bez reference karta ukáže jen aktuální cenu —
     žádný štítek „Sleva" ani procento: i holý štítek je oznámení slevy, ke
     kterému § 12a ZOS žádá předchozí cenu. Přeškrtnutá běžná cena by mohla
     klamat — přeškrtá se jen ta nejnižší za 30 dní. */
  const reference = usePriceReference(
    hasSale ? cheapestPrice?.variant_id : undefined,
    cheapestPrice?.currency_code
  )
  const lowest30d =
    reference.status === "ready" ? reference.reference.lowest_30d : null
  const salePercent = hasSale
    ? discountFromReference(cheapestPrice?.calculated_price_number, lowest30d)
    : null
  /* Štítek jen „Výprodej" nebo „Sleva" s procentem (20. 11. 2026, vývojář):
     celý název výprodeje je na stránce výrobku, na kartě se nevešel. */
  const saleName =
    reference.status === "ready"
      ? (reference.reference as { sale_name?: string | null }).sale_name?.trim() || null
      : null
  const saleWord = saleName && /v[ýy]prodej/i.test(saleName) ? "Výprodej" : "Sleva"

  /*
   * Rychlé přidání do košíku.
   *
   * Nabízí se JEN tam, kde je jednoznačné, co se přidá: produkt s jedinou
   * variantou, která je skladem. U vícevariantního zboží by tlačítko muselo
   * hádat velikost nebo barvu, u zakázkové výroby patří ke kusu ještě zadání,
   * které se píše na stránce produktu — v obou případech je poctivější poslat
   * člověka na detail, což karta stejně nabízí.
   */
  /* Dárkový poukaz s vlastní částkou: hodnotu zákazník volí až v košíku, takže
     katalogová cena (1 Kč) se na kartě neukazuje — místo ní „Vlastní částka od". */
  const customVoucher = isCustomAmountVoucher(
    product.metadata as Record<string, unknown> | null | undefined
  )

  /* Poukaz se od 30. 10. 2026 nastavuje až v košíku (hodnota, podoba,
     obdarovaný), takže rychlé přidání z karty dává smysl — přidá holý poukaz
     a košík k pokladně nepustí, dokud ho zákazník nenastaví. */

  const quickAddVariant = useMemo(() => {
    /* Zakázka (týž signál jako štítek „Na zakázku" níž): zadání a potvrzení,
       že ji nelze vrátit do 14 dnů, patří ke kusu na stránce produktu. */
    if (isMadeToOrder) return null
    if (priceOnRequest) return null
    const variants = product.variants ?? []
    if (variants.length !== 1) return null

    return maxPurchasableQuantity(variants[0]) > 0 ? variants[0] : null
  }, [isMadeToOrder, priceOnRequest, product.variants])

  /* Oblíbené se ukládají po variantě, takže platí totéž omezení jako u košíku —
     u vícevariantního kusu by karta hádala, který se má uložit. Sklad se tu
     ale neřeší: uložit si vyprodaný kus je právě ten případ, kdy to dává smysl. */
  const wishlistVariantId =
    (product.variants ?? []).length === 1 ? product.variants?.[0]?.id : undefined

  /*
   * Košík u karty se řídí tím, co jde koupit — ne tím, co leží na poličce.
   *
   * Dřív tu stálo `in-stock || last-one`, takže vyprodaný kus zůstal bez
   * tlačítka i tehdy, když ho provozovna dorobí a backend ho normálně prodá.
   * Produktová stránka se přitom ptá správně (`isPurchasable`), takže z jedné
   * a téže věci říkala mřížka „nedá se" a detail „dá se".
   *
   * `isPurchasable` pustí i „Na objednávku", a ten stav nastane JEN tam, kde
   * varianta má `allow_backorder` nebo se u ní sklad nehlídá — tedy přesně tam,
   * kde backend přidání do košíku přijme. Dokud se katalog nepřepne, zůstává
   * vyprodaný kus „Prodáno" a tlačítko se neukáže; po přepnutí naskočí samo.
   */
  const canQuickAdd =
    !hideActions &&
    Boolean(quickAddVariant && countryCode) &&
    isPurchasable(availability)

  const handleQuickAdd = useCallback(
    async (event: React.MouseEvent<HTMLButtonElement>) => {
      /* Tlačítko stojí mimo odkaz karty, takže by kliknutí neodnavigovalo —
         `stopPropagation` je tu kvůli hoveru a případným rodičovským handlerům. */
      event.stopPropagation()

      if (!quickAddVariant?.id || !countryCode || addState === "adding") return

      window.clearTimeout(resetTimer.current)
      setAddState("adding")
      holdScrollAfterAdd()

      try {
        const result = await addToCart({
          variantId: quickAddVariant.id,
          quantity: 1,
          countryCode,
        })

        if (!result?.success) {
          throw new Error(result?.message)
        }

        setAddState("added")
        resetTimer.current = window.setTimeout(
          () => setAddState("idle"),
          ADDED_FOR_MS
        )
      } catch {
        /* Košík v hlavičce se otevře sám, ale tady je člověk u mřížky —
           text tlačítka je jediné, co mu o výsledku řekne. */
        setAddState("error")
      }
    },
    [addState, countryCode, quickAddVariant]
  )

  const startInteracting = useCallback(() => setIsInteracting(true), [])
  const stopInteracting = useCallback(() => setIsInteracting(false), [])
  const handleBlurCapture = useCallback((event: React.FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setIsInteracting(false)
    }
  }, [])

  const interactionState = isInteracting ? "hover" : "initial"
  /* V obchodě (PlainShop) karta stojí od začátku: framer při reducedMotion
     přeskočí jen transformace, průhlednost z `initial` by dál dojížděla
     (změřeno na iPhonu 13. 11. 2026: opacity 0,003 při vjezdu do obrazu). */
  const plain = usePlainShop()

  return (
    <motion.article
      className={styles.root}
      layout="position"
      data-interacting={isInteracting || undefined}
      data-compact={compact || undefined}
      onMouseEnter={startInteracting}
      onMouseLeave={stopInteracting}
      onFocusCapture={startInteracting}
      onBlurCapture={handleBlurCapture}
      initial={plain || compact ? false : cardInitial}
      whileInView={plain || compact ? undefined : cardInView}
      viewport={cardViewport}
      transition={cardTransition}
      exit={cardExit}
    >
      <LocalizedClientLink
        href={href ?? `/products/${product.handle}`}
        className={styles.link}
      >
        <div className={styles.visual}>
          <div className={styles.primary}>
            <Image
              src={primaryImage}
              alt={product.title || "Výrobek"}
              fill
              priority={priority}
              quality={90}
              sizes={IMAGE_SIZES}
            />
          </div>
          {secondaryImage && (
              <motion.div
                className={styles.secondary}
                initial="initial"
                animate={interactionState}
                variants={imageAnim}
                aria-hidden="true"
              >
                <Image
                  src={secondaryImage}
                  alt=""
                  fill
                  loading="lazy"
                  quality={90}
                  sizes={IMAGE_SIZES}
                />
              </motion.div>
          )}
          <div className={styles.badges}>
            {/*
              „Prodáno" mluví o poličce, ne o tom, jestli se dá koupit.
              A customer could fall in love with a sold piece and only learn at the PDP.

              Platí i pro kus, který se dá dorobit: došel, a to je pravda, kterou
              má karta říct. Že se dá objednat, ukazuje košík vedle ceny —
              a jak dlouho se čeká, stojí na stránce produktu.

              Štítek „Na objednávku" tu schválně NENÍ — u vyprodaného kusu by
              lhal. Zakázku karta pozná podle `metadata.made_to_order` (zrcadlo
              zapnutého profilu výroby, výpis ho nese přes `+metadata`) nebo
              kategorie Zakázková výroba; ta má vlastní štítek „Na zakázku"
              s poučením, že ji nelze vrátit do 14 dnů (§ 1837 písm. d) OZ).
            */}
            {(availability === "sold-out" || hasEmptyShelf(product)) && (
              <span className={styles.badgeSold}>{availabilityLabel["sold-out"]}</span>
            )}
            {availability === "last-one" && (
              <span className={styles.badgeLast}>{availabilityLabel["last-one"]}</span>
            )}
            {/* Výpis obchodu nese jen zrcadlo `metadata.made_to_order`, ne profil
                výroby — záloha % a lhůta by chtěly dotaz na každou kartu. Proto
                tu zůstává krátká podoba štítku (audit § 0); plné znění se
                zálohou a lhůtou je na stránce produktu. */}
            {isMadeToOrder && (
              <span
                className={styles.badgeMade}
                title={madeToOrderBadgeText()}
              >
                Na zakázku
                <span className={styles.badgeNote}>
                  {" "}· {MADE_TO_ORDER_NO_RETURN_SHORT}
                </span>
              </span>
            )}
            {clearance && (
              <span title={clearance.damage ?? "Kus s vadou"}>
                Kus s vadou
              </span>
            )}
            {isNew && <span>Novinka</span>}
            {salePercent != null && (
              <span className={styles.badgeSale}>
                {saleWord} −{salePercent} %
              </span>
            )}
          </div>
          {!compact && (
          <motion.span
            className={styles.discover}
            initial="initial"
            animate={interactionState}
            data-interacting={isInteracting || undefined}
            variants={buttonAnim}
            aria-hidden="true"
          >
            <span className={styles.discoverBackground} />
            <span className={styles.discoverLabel}>Zobrazit detail</span>
            <i>→</i>
          </motion.span>
          )}
        </div>

        <div className={styles.meta}>
          <div className={styles.heading}>
            <div>
              <p>{product.type?.value || product.categories?.[0]?.name || fallbackType}</p>
              <h3>{product.title}</h3>
            </div>
            <span className={styles.index} aria-hidden="true">→</span>
          </div>
          {/* U kusu s vadou je nejdůležitější popis právě ta vada — cena na
              kartě je „cena kusu s uvedenou vadou", tak ji musí karta uvést. */}
          <p className={styles.description}>
            {clearance?.damage
              ? `Vada: ${clearance.damage}`
              : product.subtitle || product.description || fallbackDescription}
          </p>
        </div>
      </LocalizedClientLink>

      {/*
        Řádek s akcemi stojí MIMO odkaz karty: tlačítko uvnitř `<a>` je
        neplatné HTML a odečítačky obrazovky si s vnořeným ovládacím prvkem
        neporadí. Cena šla s ním, aby ikony a částka drželi jednu linku —
        proto tu není původní `.bottom`, kde cena stála vedle popisku.
      */}
      <div className={styles.actions}>
        <div className={styles.actionIcons}>
          {wishlistVariantId && !hideActions && (
            <span className={styles.iconSlot}>
              <WishlistToggle variantId={wishlistVariantId} />
            </span>
          )}
          {canQuickAdd && (
            <button
              type="button"
              className={styles.quickAdd}
              data-state={addState}
              disabled={addState === "adding"}
              onClick={handleQuickAdd}
              aria-label={
                addState === "added"
                  ? `${product.title ?? "Výrobek"} je v košíku`
                  : `Přidat ${product.title ?? "výrobek"} do košíku`
              }
            >
              {addState === "added" ? (
                <i aria-hidden="true">✓</i>
              ) : (
                <Cart size="19" color="currentColor" />
              )}
            </button>
          )}
        </div>

        <div className={styles.price}>
          {/* Sleva na kartě: štítek s procentem, přeškrtnutá nejnižší cena za
              30 dní před slevou (§ 12a ZOS) a nová cena zeleně. Bez věty pod
              cenou — vysvětlení má stránka výrobku (20. 11. 2026, vývojář). */}
          <span className={styles.priceRow}>
          {salePercent != null && lowest30d != null && (
            <del className={styles.priceWas} data-testid="card-price-was">
              {convertToLocale({
                amount: lowest30d,
                currency_code: cheapestPrice?.currency_code ?? "czk",
              })}
            </del>
          )}
          <strong className={salePercent != null && lowest30d != null ? styles.priceSale : undefined}>
            {customVoucher
              ? voucherFromLabel(
                  voucherConfig(
                    product.metadata as Record<string, unknown> | null | undefined
                  )
                )
              : priceOnRequest
                ? "Cena po domluvě"
                : cheapestPrice?.calculated_price || "Cena na dotaz"}
          </strong>
          </span>
          {clearance && cheapestPrice?.calculated_price && (
            <small className={styles.priceNote}>
              {clearance.damage ? "Cena kusu s uvedenou vadou" : "Cena kusu s vadou"}
            </small>
          )}
        </div>
      </div>
    </motion.article>
  )
}

/* The grid re-renders on every filter change, load-more and refresh tick. Without this, each of
   those re-rendered all N cards even though their props were unchanged. */
export default memo(ProductCard)
