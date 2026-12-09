import { HttpTypes } from "@medusajs/types"
import CartButton from "./button/cart-button"
import BuyNowButton from "./buy-now"
import WishlistToggle from "@modules/products/components/wishlist-toggle"
import {
  availabilityLabel,
  isPurchasable,
  type Availability,
} from "@lib/util/availability"
import { backorderNote as vlastniCekani } from "@lib/util/backorder"
import { itemText } from "@lib/util/site-copy"
import type { CopyBlock } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"
import { packagingPriceCzkOf } from "@lib/util/packaging"

/**
 * Texty nákupu z bloku `global.produkt` (položky `nakup.*`). V kódu zůstává:
 * slovník dostupnosti (Skladem / Poslední kus / Na objednávku — sdílený
 * s kartami), věta o dobírce (pravidlo platby), režim výběru do úpravy
 * objednávky a chybové hlášky.
 */
const BUY_DEFAULTS = {
  "nakup.vyber": "Vyberte provedení",
  "nakup.pridat": "Přidat do košíku",
  "nakup.pridavame": "Přidáváme…",
  "nakup.pridano": "Přidáno do košíku",
  "nakup.v-kosiku": "Máte to v košíku.",
  "nakup.balne": "Každý kus balíme zvlášť proti poškození.",
} as const

/** Add-to-cart is the moment the sale is made or lost; each state has to be visible. */
export type AddToCartState =
  | { kind: "idle" }
  | { kind: "adding" }
  | { kind: "added" }
  | { kind: "error"; message: string }

type CTAProps = {
  inStock: boolean
  selectedVariant: HttpTypes.StoreProductVariant | undefined
  variant?: HttpTypes.StoreProductVariant
  product: HttpTypes.StoreProduct
  disabled?: boolean
  isAdding: boolean
  addState?: AddToCartState
  isValidVariant: boolean
  availability?: Availability
  /** Merchant's own sentence about the wait when buying a sold-out piece. */
  backorderNote?: string | null
  /** Whether the carrier may collect cash for this piece — said up front. */
  codAllowed?: boolean
  quantity?: number
  maxQuantity?: number
  onQuantityChange?: (next: number) => void
  handleAddToCart: () => void
  options?: Record<string, string | undefined>
  wishlistItems?: any[]
  isAuthenticated?: boolean
  /** Route country — the express flow the buy-now button opens is per-country. */
  countryCode?: string
  /** Product-side gate: not made-to-order, not a commission piece. */
  showBuyNow?: boolean
  /** Build-time hint (logged-in + saved address); the button re-probes live. */
  buyNowEligible?: boolean
  /**
   * Režim výběru do úpravy objednávky: tlačítko nese `label` („Přidat
   * k objednávce #N") a volá `handleAddToCart` předaný volajícím (ten nesahá
   * na košík). Oblíbené, „Koupit ihned" a věta o dobírce se schovají — nic se
   * tu nekupuje, platba je daná objednávkou. `blocked` = provedení, které
   * server nedovolí (`blockedText` to řekne vlastními slovy), `note` = věta
   * pod tlačítkem (u výměny kolik kusů se vymění).
   */
  pick?: { label: string; blocked: boolean; blockedText?: string; note?: string }
  /** Blok `global.produkt` — texty nákupu (viz BUY_DEFAULTS). */
  texts?: CopyBlock
  /**
   * Stav skladu vedle „Počet kusů" (18. 11. 2026, majitelka: „není na první
   * pohled zřejmé, jestli je produkt skladem, nebo na objednávku"). Jen
   * u běžného zboží — zakázka, poukaz a balíček mají vlastní věty.
   */
  showStock?: boolean
}

/**
 * Jen tři podoby (18. 11. 2026, přání majitele): „Skladem 3 ks",
 * „Poslední kus", „Není skladem". Nic víc — čekání na výrobu říká věta
 * pod tlačítkem.
 */
const stockStatus = (
  availability: Availability,
  variant?: HttpTypes.StoreProductVariant
): { inStock: boolean; text: string } => {
  const kusu = variant?.manage_inventory ? (variant.inventory_quantity ?? 0) : null
  if (availability === "last-one") return { inStock: true, text: "Poslední kus" }
  if (availability === "in-stock") {
    return { inStock: true, text: kusu && kusu > 0 ? `Skladem ${kusu} ks` : "Skladem" }
  }
  return { inStock: false, text: "Není skladem" }
}

const StockBadge = ({ stock }: { stock: { inStock: boolean; text: string } }) => (
  <p
    className={`product__details__cta__stock ${
      stock.inStock ? "product__details__cta__stock--in" : "product__details__cta__stock--out"
    }`}
    data-testid="product-stock-status"
  >
    <span aria-hidden className="product__details__cta__stockDot" />
    {stock.text}
  </p>
)

export default function CTA({
  inStock,
  selectedVariant,
  product,
  isAdding,
  addState = { kind: "idle" },
  isValidVariant,
  availability = "made-to-order",
  backorderNote = null,
  codAllowed = false,
  quantity = 1,
  maxQuantity = 0,
  onQuantityChange,
  handleAddToCart,
  wishlistItems,
  isAuthenticated,
  countryCode,
  showBuyNow = false,
  buyNowEligible = false,
  pick,
  texts,
  showStock = false,
}: CTAProps) {
  const stock = showStock && selectedVariant && !pick ? stockStatus(availability, selectedVariant) : null

  /*
   * Poznámka o čekání (18. 11. 2026, majitelka: „zpráva pro zákazníka tam
   * není"). Vyprodaný kus = celá věta. Kus SKLADEM, který jde objednat
   * i po vyprodání, dřív neukázal nic — a kdo bere víc kusů, než je na
   * skladě, se o čekání nedozvěděl. Teď i tam, uvedené tím, že jde o další
   * kusy; jen vlastní věta výrobku (společná věta „Není-li výrobek skladem…"
   * je psaná pro vyprodaný kus).
   */
  const vlastni = vlastniCekani(product)
  const cekani =
    availability === "made-to-order"
      ? backorderNote
      : vlastni &&
          selectedVariant?.allow_backorder &&
          (availability === "in-stock" || availability === "last-one")
        ? `Další kusy na objednávku — ${
            // Malé první písmeno jen u běžného slova, ne u zkratky („ČR").
            vlastni.length > 1 && vlastni[1] === vlastni[1].toLocaleLowerCase("cs")
              ? vlastni[0].toLocaleLowerCase("cs") + vlastni.slice(1)
              : vlastni
          }`
        : null
  const text = (label: keyof typeof BUY_DEFAULTS) => itemText(texts, label, BUY_DEFAULTS[label])
  const frostResistant =
    product.metadata?.frost_resistant === true ||
    product.metadata?.frost_resistant === "true"
  // A stepper only makes sense where more than one can be bought.
  const showStepper =
    Boolean(onQuantityChange) &&
    isPurchasable(availability) &&
    maxQuantity > 1 &&
    !pick?.blocked
  /* Název tlačítka se mění se stavem, takže se v místě neupravuje (editor by
     uložil jen ten, který je zrovna vidět) — jen ve formuláři bloku. Režim
     výběru do úpravy objednávky a vyprodané provedení drží kód. */
  const label = !selectedVariant
    ? text("nakup.vyber")
    : pick?.blocked
      ? "Tohle provedení nejde"
      : !inStock || !isValidVariant
        ? availabilityLabel["sold-out"]
        : pick
          ? addState.kind === "added"
            ? "Hotovo — vracíme vás na úpravu…"
            : pick.label
          : addState.kind === "added"
            ? text("nakup.pridano")
            : addState.kind === "adding"
              ? text("nakup.pridavame")
              : text("nakup.pridat")

  return (
    <div className="product__details__cta__buy">
      {/* Bez stepperu (jediný kus k mání) stojí stav skladu sám. */}
      {stock && !showStepper && (
        <div className="product__details__cta__quantity">
          <StockBadge stock={stock} />
        </div>
      )}
      {showStepper && (
        <div className="product__details__cta__quantity">
          {stock && <StockBadge stock={stock} />}
          <span id="qty-label">Počet kusů</span>
          <div role="group" aria-labelledby="qty-label">
            <button
              type="button"
              onClick={() => onQuantityChange?.(Math.max(1, quantity - 1))}
              disabled={quantity <= 1}
              aria-label="Snížit počet kusů"
            >
              −
            </button>
            <output aria-live="polite">{quantity}</output>
            <button
              type="button"
              onClick={() => onQuantityChange?.(Math.min(maxQuantity, quantity + 1))}
              disabled={quantity >= maxQuantity}
              aria-label="Zvýšit počet kusů"
            >
              +
            </button>
          </div>
        </div>
      )}

      <div className="product__details__cta__buy__buttons">
        {!pick && (
          <div className="product__details__cta__buy__button__add">
            <WishlistToggle
              variantId={selectedVariant?.id}
              wishlistItems={wishlistItems}
              isAuthenticated={isAuthenticated}
            />
          </div>
        )}
        <CartButton
          onClick={handleAddToCart}
          disabled={
            !inStock ||
            !selectedVariant ||
            isAdding ||
            !isValidVariant ||
            Boolean(pick?.blocked) ||
            Boolean(pick && addState.kind === "added")
          }
          isLoading={isAdding}
          data-testid="add-product-button"
        >
          {label}
        </CartButton>

        {/* One click from here to the express payment step — only for a
            logged-in customer whose account already knows where to deliver.

            Stojí v TÉŽE řadě jako „Přidat do košíku", ne pod ní: jsou to dvě
            varianty jednoho rozhodnutí („chci to"), a pod sebou vypadaly jako
            dva různé kroky. Řada se umí zalomit (`flex-wrap`), takže na úzkém
            sloupci spadne druhé tlačítko pod první samo. */}
        {!pick && showBuyNow && countryCode && inStock && isValidVariant && (
          <BuyNowButton
            variantId={selectedVariant?.id}
            quantity={quantity}
            countryCode={countryCode}
            handle={product.handle}
            initialEligible={buyNowEligible}
            disabled={!inStock || !selectedVariant || isAdding || !isValidVariant}
          />
        )}
      </div>

      {frostResistant && (
        <span
          className="product__details__cta__frostLabel"
          data-testid="product-frost-resistant-label"
        >
          Mrazuvzdorné
        </span>
      )}

      {addState.kind === "error" && (
        <p className="product__details__cta__error" role="alert">
          {addState.message}
        </p>
      )}
      {addState.kind === "added" && (
        <p
          className="product__details__cta__confirm"
          role="status"
          {...(pick ? {} : editableItem(texts, "nakup.v-kosiku"))}
        >
          {pick ? "Je to v návrhu úpravy." : text("nakup.v-kosiku")}
        </p>
      )}
      {pick?.blocked && (
        <p className="product__details__cta__error">
          {pick.blockedText ??
            "Tohle provedení k objednávce přidat nejde — vyberte prosím jiné."}
        </p>
      )}
      {pick?.note && !pick.blocked && <p>{pick.note}</p>}

      {/* One vocabulary, shared with the cards and the badge: Skladem / Poslední kus /
          Prodáno / Na objednávku (spec §12).
          Skryto (16. 11. 2026, vývojář): dostupnost už stojí v hlavičce sloupce
          („Vaše volba · Na objednávku"), tady se jen opakovala.
      <p>{availabilityLabel[availability]}</p>
      */}

      {/* The wait, in the merchant's words — only when the piece really is
          being made for this order, i.e. the availability says so. */}
      {cekani && <p className="product__details__cta__backorderNote">{cekani}</p>}

      {/* Dobírka, said before checkout — finding out at the payment step
          feels like a trap, so the product page says it here. Ve výběru do
          objednávky ne: platba je daná objednávkou a nedobírkové kusy server
          do nabídky dobírkové objednávky vůbec nepustí. */}
      {/* Jen výjimka (vývojář 12. 10.): dobírka je výchozí, takže se říká jen
          tam, kde NEJDE — zakázka, zahraničí, vypnutá u výrobku. */}
      {!pick && !codAllowed && (
        <p className="product__details__cta__codNote">Nelze objednat na dobírku.</p>
      )}

      {/* Balné (vývojář 12. 10.): bez částky, jen proč — každý kus má vlastní
          balení proti poškození, v košíku je pak jako položka pod výrobkem. */}
      {/* Jen když se balné opravdu účtuje (14. 11. 2026) — jinak cena nad
          tlačítkem říká „Balné u tohoto výrobku neúčtujeme" a tahle věta
          hned pod ní „balné uvidíte v košíku". */}
      {!pick && packagingPriceCzkOf(product as { metadata?: Record<string, unknown> | null }) > 0 && (
        <p
          className="product__details__cta__codNote"
          data-testid="product-packaging-note"
          {...editableItem(texts, "nakup.balne")}
        >
          {text("nakup.balne")}
        </p>
      )}
    </div>
  )
}
