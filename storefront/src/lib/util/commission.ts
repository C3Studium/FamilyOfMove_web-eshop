import { isInternationalShippingOption } from "@lib/util/international-shipping"
import { FOM_SHOP } from "@lib/fom-shop"
/**
 * Zakázková výroba — commissioned pieces, and the rules that follow them through checkout.
 *
 * Two different things in the admin can make a line a commission, and both count:
 *
 *  - the **Zakázková Výroba category**, which is how the catalogue is organised today; and
 *  - an enabled **production profile**, which is what drives the deposit and is set per
 *    product on the made-to-order screen.
 *
 * They do not currently overlap: the nine products in the category have no production profile,
 * so a rule written against the profile alone would never fire. Reading either keeps the
 * shipping restriction working now and still working once profiles are filled in.
 */

export const COMMISSION_CATEGORY_HANDLE = "zakazkova-vyroba"

type CartLike = {
  items?: { product?: { categories?: { handle?: string | null }[] | null } | null }[] | null
}

/** True when the line's product sits in the commission category. */
export const isCommissionLine = (item: {
  product?: { categories?: { handle?: string | null }[] | null } | null
}) =>
  /* FOM: zakázky v e-shopu nejsou (lib/fom-shop.ts). */
  FOM_SHOP.madeToOrder &&
  (item?.product?.categories ?? []).some(
    (category) => category?.handle === COMMISSION_CATEGORY_HANDLE
  )

export const cartHasCommissionCategory = (cart: CartLike | null | undefined) =>
  (cart?.items ?? []).some(isCommissionLine)

/**
 * True when a cart/order line is a commission by ANY signal we have:
 *  - the catalogue category (`isCommissionLine`), or
 *  - the product's made-to-order marker, set by the production profile
 *    (`product.metadata.made_to_order`), or
 *  - a brief already written onto the line (`metadata.made_to_order`).
 *
 * The product marker is the one that matters in practice: a zakázka driven only by a production
 * profile has no category and, until the customer writes something, no brief — so without it the
 * checkout showed the deposit slider (which reads the profile) but never the brief box, and the
 * customer had nowhere to say what they wanted. Reads `product.metadata`, which the cart query
 * already carries via `+items.product.metadata`.
 */
export const isMadeToOrderLine = (item: {
  product?: {
    categories?: { handle?: string | null }[] | null
    metadata?: Record<string, any> | null
  } | null
  metadata?: Record<string, any> | null
}): boolean =>
  FOM_SHOP.madeToOrder &&
  (isCommissionLine(item) ||
    Boolean(item?.product?.metadata?.made_to_order) ||
    Boolean(item?.metadata?.made_to_order))

/**
 * The owner's instruction — „co mi pošlete" — shown at the top of the brief. Mirrored onto the
 * product from the production profile's `specification_prompt`, so the line carries it without a
 * second request. Empty string when she left the field blank (the brief then shows its own lede).
 */
export const commissionPrompt = (item: {
  product?: { metadata?: Record<string, any> | null } | null
}): string => {
  const prompt = item?.product?.metadata?.made_to_order_prompt
  return typeof prompt === "string" ? prompt.trim() : ""
}

/**
 * Výrobní lhůta jedné zakázkové položky pro předsmluvní souhrn v pokladně.
 * `label: null` = lhůtu profil nemá (nebo zakázka je jen kategorií bez profilu).
 */
export type ProductionLeadTime = {
  line_id: string
  title: string
  label: string | null
  /**
   * Smluvní podmínky zakázky z profilu (audit § 0): záloha v % (Z2, přepis u
   * provedení má přednost) a nejdelší lhůta ve dnech od zahájení výroby (Z9).
   * `null` = profil to nemá → pokladna údaj vynechá, nic nevymýšlí.
   */
  deposit_percentage?: number | null
  production_time_max_days?: number | null
}

type LeadTimeProfile = {
  production_time_min_days?: number | null
  production_time_max_days?: number | null
  default_deposit_percentage?: number | null
  variants?:
    | {
        variant_id: string
        deposit_percentage_override?: number | null
        production_time_min_days_override?: number | null
        production_time_max_days_override?: number | null
      }[]
    | null
}

/**
 * Záloha % a nejdelší lhůta pro provedení — totéž, co ukazuje stránka produktu
 * (`depositPercentageFor`, `productionMaxDaysFor` v `@lib/util/made-to-order`),
 * jen nad volnějším tvarem profilu, který sem přijde ze store API.
 */
export const productionTermsFor = (
  profile: LeadTimeProfile | null | undefined,
  variantId?: string | null
): Pick<ProductionLeadTime, "deposit_percentage" | "production_time_max_days"> => {
  if (!profile) return { deposit_percentage: null, production_time_max_days: null }
  const override = profile.variants?.find((rule) => rule.variant_id === variantId)
  const deposit =
    override?.deposit_percentage_override ?? profile.default_deposit_percentage ?? null
  const max =
    override?.production_time_max_days_override ?? profile.production_time_max_days ?? null
  return {
    deposit_percentage: typeof deposit === "number" && deposit > 0 ? deposit : null,
    production_time_max_days: typeof max === "number" && max > 0 ? max : null,
  }
}

/**
 * „14–42 dní" / „do 42 dní" / „od 14 dní" pro variantu — přepis lhůty u
 * varianty (store API `production-profile` ho vrací) má přednost před lhůtou
 * produktu. Stejná slova jako `productionTimeLabel` na stránce produktu.
 */
export const productionLeadTimeLabel = (
  profile: LeadTimeProfile | null | undefined,
  variantId?: string | null
): string | null => {
  if (!profile) return null
  const override = profile.variants?.find((rule) => rule.variant_id === variantId)
  const min = override?.production_time_min_days_override ?? profile.production_time_min_days
  const max = override?.production_time_max_days_override ?? profile.production_time_max_days

  if (min && max) return min === max ? `${max} dní` : `${min}–${max} dní`
  if (max) return `do ${max} dní`
  if (min) return `od ${min} dní`
  return null
}

const fold = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLocaleLowerCase("cs")

/**
 * Whether a delivery option may carry a commission: collection in person, or the carrier
 * service that handles fragile goods. Matched on the option's name because that is what the
 * owner controls in the admin — the fragile service has no flag of its own, and a hard-coded
 * option id would break the first time she recreates it (which is exactly how the two Česká
 * pošta options ended up pointing at a provider that no longer exists).
 */
/** Křehký balík České pošty (podle názvu volby, viz níž). */
export const isFragileCarriage = (option: { name?: string | null } | null | undefined) =>
  fold(option?.name ?? "").includes("krehke")

/*
 * Křehké / zakázka / cena po domluvě (16. 11. 2026): dřív jen samostatná
 * volba „Česká Pošta - Křehké". Ta skončila — příplatek za křehké se přičte
 * k běžné volbě (backend lib/shipping-rates). Smí tedy všechno KROMĚ
 * Balíkovny do výdejního místa / BOXu (tam ČP službu „Křehce" nepřipouští):
 * Česká pošta, Balíkovna na adresu a osobní odběr.
 */
export const deliveryAllowsCommission = (
  option: { name?: string | null; data?: Record<string, unknown> | null } | null | undefined,
  isPickup: boolean
) => {
  if (isPickup) return true
  // Do zahraničí je jen tahle jedna volba — křehké kusy i zakázky jdou s ní
  // (balí je majitelka sama, cena je z ceníku ČP po zemích).
  if (isInternationalShippingOption(option)) return true
  const name = fold(option?.name ?? "")
  if (name.includes("krehke")) return true
  return !(name.includes("balikovna") && !name.includes("adres"))
}
