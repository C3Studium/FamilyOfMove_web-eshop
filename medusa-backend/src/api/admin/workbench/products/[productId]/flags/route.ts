import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError, Modules } from "@medusajs/framework/utils"
import { applyDiscountableRule } from "../../../../../../lib/discountable"
import revalidateStorefront from "../../../../../../subscribers/revalidate-storefront"
import { MADE_TO_ORDER_MODULE } from "../../../../../../modules/made-to-order"
import { z } from "@medusajs/framework/zod"
import type { ShippingClass } from "../../../../../../lib/shipping-rates"

/** Hodnoty pro z.enum (potřebuje n-tici; `SHIPPING_CLASSES` v lib je pole). */
const SHIPPING_CLASS_VALUES = ["male", "velke", "poukaz"] as const satisfies readonly ShippingClass[]

/**
 * The one place a product's workbench flags are written.
 *
 * ## Why this exists
 *
 * `POST /admin/products/:id` **replaces** `metadata` rather than merging it, and by 2026-08-07
 * four separate controls were each writing their own key straight to it — clearance, dobírka,
 * křehké and the packaging price. Every one of them silently erased the other three. Marking a
 * piece fragile un-marked it for dobírka; pricing its packaging in Balení+ made it not fragile
 * again. Nothing errored, and the damage was invisible until checkout behaved wrongly.
 *
 * So every one of those controls now comes here instead. This route reads what is stored,
 * applies only the keys it was given, and writes the whole object back — the read-modify-write
 * that each caller was skipping.
 *
 * ## Why the keys are a fixed list
 *
 * Product metadata is shared with anything else that wants to hang a value off a product. An
 * endpoint that merged arbitrary keys would let a typo introduce a field nothing reads and
 * nothing cleans up, and it would let this route quietly become the place where *any* product
 * data is written. It accepts these four because these four are what the workbench owns.
 *
 * Not concurrency-safe against simultaneous edits to *different* keys of the same product —
 * two people saving different flags on the same piece in the same second could lose one. She
 * is the only user of this admin, so the cost of a transaction here is not worth it; noting it
 * rather than pretending otherwise.
 */

export const PatchFlagsSchema = z
  .object({
    /** Damaged-clearance piece — decides the Poškozené tab. */
    clearance: z.boolean().optional(),
    /** May the carrier collect cash for this piece. */
    cod_allowed: z.boolean().optional(),
    /** Forces the whole basket onto fragile carriage. */
    fragile: z.boolean().optional(),
    /**
     * What wrapping this piece costs, in CZK. `null` clears it back to the shop
     * default — distinct from "leave unchanged", which is omitting the key.
     */
    packaging_price: z.number().min(0).nullable().optional(),
    /**
     * Archived: kept in the database, gone from the shop and from the working
     * lists. Deliberately not a delete — an archived product still owns its
     * order history, and deleting it would take that with it.
     */
    archived: z.boolean().optional(),
    /**
     * Personalized piece: the price scales with the height × width the
     * customer enters. Read by the cart workflows
     * (`workflows/hooks/validate-personalized-product.ts`); until the product
     * detail page grew a switch for it, nothing could set it.
     */
    is_personalized: z.boolean().optional(),
    /**
     * The customer-facing sentence shown when a sold-out piece keeps selling
     * on backorder — „jak dlouho trvá vyrobit". Read by the storefront
     * (`storefront/src/lib/util/backorder.ts`). `null` clears it.
     */
    backorder_note: z.string().trim().max(300).nullable().optional(),
    /**
     * Free-text dimensions („výška 12 cm, ø 9 cm") — products don't fit three
     * numeric boxes, a thrown vase has a height and a diameter. Replaces the
     * native length/width/height on the product page. `null` clears it.
     */
    dimensions: z.string().trim().max(200).nullable().optional(),
    /**
     * Popis poškození u výprodejového kusu — co je za vadu. Zakládá ho flow
     * „poškozený kus z produktu" a edituje se na stránce produktu; ukazuje se
     * zákazníkovi (storefront čte `metadata.clearance_damage`). `null` maže.
     */
    clearance_damage: z.string().trim().max(2000).nullable().optional(),
    /**
     * Zakázka: „co má zákazník poslat" — rozměry, barvu, fotku místa. Edituje
     * se na stránce produktu (pod Podtitulkem, jen u zakázek) a ukazuje se
     * zákazníkovi jako instrukce v poznámkovém bloku v košíku i v Přehledu
     * (storefront čte `metadata.made_to_order_prompt`). `null` maže → spadne na
     * obecný text. Viz [[zakazka-poznamkovy-blok]].
     */
    made_to_order_prompt: z.string().trim().max(2000).nullable().optional(),
    /**
     * Fotky k popisu (15. 11. 2026) — ukazují se pod popiskem v Detailech
     * výrobku (storefront čte `metadata.detail_images`). Nahrávají se přes
     * `/admin/uploads`, sem jde seznam adres v pořadí. `null`/`[]` maže.
     */
    detail_images: z.array(z.string().trim().min(1).max(1000)).max(12).nullable().optional(),
    /**
     * Fotka pro vyhledávače (21. 11. 2026) — adresa jedné z fotek výrobku,
     * kterou storefront dá do náhledu odkazu (og:image) a jako první do
     * strukturovaných dat výrobku (lib/seo/product-jsonld). Volí se v
     * Produkty+ „…" › Fotka pro vyhledávače. `null` = zpět na náhled kusu.
     */
    seo_image: z.string().trim().min(1).max(1000).nullable().optional(),
    /** Whether the piece survives frost — pots and garden pieces care. */
    frost_resistant: z.boolean().optional(),
    /**
     * „Bez slevových kódů" — ruční vyloučení ze slevových kódů (přepínač
     * v Produkty+, i hromadně přes záložku). Čte ho `lib/discountable.ts`
     * (`smiDostatSlevu`), takže zápis sem přes `product.updated` srovná
     * `product.discountable` a nativní Medusa pak na položku kód nepustí.
     * U balíčků se promítá i na položky komponent v košíku (balíček jde do
     * košíku jako komponenty, ne jako složený produkt).
     */
    no_promo: z.boolean().optional(),
    /**
     * „Cena po domluvě" — výrobek se neprodává z ceníku, cena vzniká až po
     * poptávce (lib/price-on-request.ts). Storefront ukazuje „Cena po
     * domluvě" a vede na poptávku; backend odmítne vložení do košíku.
     */
    price_on_request: z.boolean().optional(),
    /**
     * Typ produktu „Dárkový poukaz“ — za každý zaplacený kus vznikne poukaz
     * s vlastním kódem (lib/gift-voucher-orders.ts). Widget zapíná zároveň
     * `no_promo`: na koupi poukazu slevový kód neplatí (OP čl. XI).
     */
    gift_voucher: z.boolean().optional(),
    /**
     * Velikost zásilky (16. 11. 2026) — podle ní pokladna počítá poštovné:
     * malá / velká zásilka dopravce, čisté poukazy mají vlastní cenu.
     * Nastavuje se v Produkty+ („…" u řádku i hromadně). Bez hodnoty platí
     * `male`, u dárkového poukazu `poukaz`. Jen tyhle tři — cokoli jiného
     * by pokladna potichu brala jako malé, tak se to odmítne už tady.
     */
    shipping_class: z
      .enum(SHIPPING_CLASS_VALUES, {
        message: "Velikost zásilky musí být Malé, Velké, nebo Poukaz.",
      })
      .optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: "Neposlali jste žádnou změnu.",
  })

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const parsed = PatchFlagsSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      parsed.error.issues[0]?.message ?? "Neplatná změna."
    )
  }

  const productModule = req.scope.resolve(Modules.PRODUCT)
  const [product] = await productModule.listProducts(
    { id: req.params.productId } as never,
    { take: 1, select: ["id", "metadata", "discountable"] as never }
  )

  if (!product) {
    throw new MedusaError(MedusaError.Types.NOT_FOUND, "Produkt nebyl nalezen.")
  }

  // Read, merge, write — the step each caller used to skip.
  const metadata: Record<string, unknown> = {
    ...((product as any).metadata ?? {}),
    ...parsed.data,
  }

  // Cena po domluvě = vždy zakázka (vývojář 24. 10.): zapnutí zároveň zapne
  // profil zakázkové výroby (výchozí hodnoty, existující se jen zapne) a jeho
  // zrcadlo `metadata.made_to_order`. Vypnutí ceny po domluvě zakázku nechá —
  // ta může dál běžet s pevnou cenou; vypíná se v Typu produktu zvlášť.
  if (parsed.data.price_on_request === true) {
    const madeToOrder = req.scope.resolve<any>(MADE_TO_ORDER_MODULE)
    const [profile] = await madeToOrder.listProductProductionProfiles({ product_id: req.params.productId })
    if (profile) {
      if (!profile.enabled) await madeToOrder.updateProductProductionProfiles({ id: profile.id, enabled: true })
    } else {
      await madeToOrder.createProductProductionProfiles({
        product_id: req.params.productId,
        enabled: true,
        specification_required: true,
        production_time_min_days: 14,
        production_time_max_days: 42,
        default_deposit_percentage: 25,
      })
    }
    metadata.made_to_order = true
  }

  await productModule.updateProducts(req.params.productId, {
    metadata,
  } as never)

  // „Bez slev. kódů", poukaz a výprodej rozhodují o `product.discountable`.
  // Přímý zápis do modulu nevydá `product.updated` (naměřeno 24. 10. v sandboxu:
  // no_promo zůstalo discountable až do nočního přepočtu), proto se pravidlo
  // srovná hned tady — jen pro tenhle produkt, zbytek dělá denní úloha.
  if (["no_promo", "gift_voucher", "clearance"].some((key) => key in parsed.data)) {
    await applyDiscountableRule(req.scope, [
      { id: req.params.productId, discountable: (product as any).discountable, metadata },
    ]).catch((error) =>
      req.scope
        .resolve("logger")
        .warn(`[discountable] Přepočet po změně příznaků se nepodařil: ${(error as Error)?.message ?? error}`)
    )
  }

  /* Přímý zápis do modulu nevydá `product.updated`, takže si obchod změnu
     (rozměry, fotky k popisu, poznámky…) jinak všiml až po 5 minutách, kdy
     vyprší mezipaměť katalogu. Obnova se vyžádá rovnou; nikdy nevyhodí. */
  await revalidateStorefront({
    container: req.scope,
    event: { name: "product.flags-updated", data: { id: req.params.productId } },
  } as never)

  res.status(200).json({
    id: req.params.productId,
    metadata,
  })
}
