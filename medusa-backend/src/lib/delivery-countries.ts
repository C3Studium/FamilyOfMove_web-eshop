import type {
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
} from "@medusajs/framework/http"
import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"

/**
 * Doručujeme jen do zemí zapnutých regionů (29. 11. 2026, právní brief A2/A3).
 *
 * ## Proč se region vypíná, a ne maže
 *
 * Od 12. 8. 2026 platí nařízení o obalech (PPWR): každá zásilka do jiného státu
 * EU znamená registraci v té zemi. Slovensko se vrátí, až bude mít majitelka
 * zplnomocněného zástupce (vývojář, 29. 11.: „disable, don't remove"). Region
 * Europe (EUR) proto zůstává i se zeměmi, cenami a volbami dopravy — jen má
 * v metadatech `sales_disabled: true`. Zapnout zpět = smazat ten klíč nebo dát
 * `false` (Medusa admin › Nastavení › Regiony › Europe › Metadata).
 *
 * ## Co vypnutý region znamená
 *
 * 1. `GET /store/regions` ho nevrací — storefront (middleware i přepínač zemí)
 *    ho nezná, `/sk/…` spadne na výchozí `/cz`, sitemap a hreflang ho nevidí.
 * 2. Košík do něj nejde založit ani přepnout.
 * 3. Košík, který v něm už leží, nedojde k platbě ani k dokončení.
 *
 * Bod 3 hlídá i doručovací zemi: musí patřit zapnutému regionu. Nařízení
 * o geoblokování nám nedovoluje odmítnout zákazníka kvůli státní příslušnosti
 * nebo bydlišti, ale nenutí nás doručovat do jeho země — proto se kontroluje
 * jen MÍSTO DODÁNÍ, nikdy fakturační adresa, IP ani karta.
 */

export const REGION_SALES_DISABLED_KEY = "sales_disabled"

/** Věta z právního briefu („Krátká věta na web"), doslova. */
export const CZ_ONLY_MESSAGE =
  "Doručujeme pouze v České republice. Pokud nakupujete ze zahraničí, zvolte českou doručovací adresu, Balíkovnu nebo osobní odběr v provozovně."

export const REGION_OFF_MESSAGE =
  "Nákup v této části obchodu je dočasně vypnutý. Přepněte prosím obchod na Česko — doručujeme na adresy v České republice, do Balíkovny i k osobnímu odběru v provozovně."

const OTHER_COUNTRY_MESSAGE = "Na adresu v této zemi nedoručujeme. Zvolte prosím doručovací adresu v zemi, kam zboží posíláme."

type RegionLike = {
  id?: string
  metadata?: Record<string, unknown> | null
  countries?: Array<{ iso_2?: string | null } | null> | null
} | null | undefined

type CartLike = {
  region?: RegionLike
  shipping_address?: { country_code?: string | null } | null
}

export const isRegionSalesDisabled = (region: RegionLike): boolean => {
  const flag = region?.metadata?.[REGION_SALES_DISABLED_KEY]
  return flag === true || flag === "true"
}

/** Regiony, ve kterých se prodává — vypnuté zůstávají v datech, jen se nenabízejí. */
export const saleRegions = <T extends RegionLike>(regions: T[]): T[] =>
  regions.filter((region) => !isRegionSalesDisabled(region))

export const enabledDeliveryCountries = (regions: RegionLike[]): Set<string> => {
  const countries = new Set<string>()
  for (const region of saleRegions(regions)) {
    for (const country of region?.countries ?? []) {
      const code = String(country?.iso_2 ?? "").toLowerCase()
      if (code) countries.add(code)
    }
  }
  return countries
}

/** Proč košík nesmí k platbě nebo k dokončení; `null` = smí. */
export const deliveryRefusal = (cart: CartLike, enabledCountries: Set<string>): string | null => {
  if (isRegionSalesDisabled(cart.region)) return REGION_OFF_MESSAGE
  const country = String(cart.shipping_address?.country_code ?? "").toLowerCase()
  if (!country || enabledCountries.has(country)) return null
  return enabledCountries.size === 1 && enabledCountries.has("cz") ? CZ_ONLY_MESSAGE : OTHER_COUNTRY_MESSAGE
}

/* ── Čtení regionů (krátká paměť — middleware běží u každého košíku) ── */

let cache: { at: number; regions: RegionLike[] } | null = null
const CACHE_MS = 30_000

const loadRegions = async (container: MedusaContainer): Promise<RegionLike[]> => {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.regions
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "region",
    fields: ["id", "metadata", "countries.iso_2"],
  })
  cache = { at: Date.now(), regions: data as RegionLike[] }
  return cache.regions
}

/** Jen pro testy a po změně regionu v adminu (jinak platí do 30 s). */
export const forgetRegionCache = () => {
  cache = null
}

const disabledRegionIds = async (container: MedusaContainer) =>
  new Set(
    (await loadRegions(container))
      .filter(isRegionSalesDisabled)
      .map((region) => String(region?.id ?? ""))
  )

const logger = (req: MedusaRequest) =>
  req.scope.resolve(ContainerRegistrationKeys.LOGGER) as { warn: (m: string) => void }

/**
 * `GET /store/regions` a `/store/regions/:id`: vypnutý region se nevrací.
 * Seznam se filtruje až v odpovědi (Medusa ji sestaví sama) — chyba čtení
 * regionů odpověď neshodí, jen nechá seznam, jak je.
 */
export const hideSwitchedOffRegions = () => {
  return async (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => {
    let disabled: Set<string>
    try {
      disabled = await disabledRegionIds(req.scope)
    } catch (error) {
      logger(req).warn(`[doručení] seznam vypnutých regionů se nepodařilo přečíst: ${String(error)}`)
      return next()
    }
    if (!disabled.size) return next()
    const json = res.json.bind(res)
    res.json = ((body: any) => {
      if (Array.isArray(body?.regions)) {
        const before = body.regions.length
        body.regions = body.regions.filter((region: any) => !disabled.has(String(region?.id)))
        if (typeof body.count === "number") body.count -= before - body.regions.length
      } else if (body?.region && disabled.has(String(body.region.id))) {
        res.status(404)
        return json({ type: "not_found", message: `Region with id: ${body.region.id} was not found` })
      }
      return json(body)
    }) as typeof res.json
    next()
  }
}

/** `POST /store/carts` a `/store/carts/:id`: do vypnutého regionu se košík nezaloží ani nepřepne. */
export const refuseSwitchedOffRegionCart = () => {
  return async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    const regionId = (req.body as any)?.region_id
    if (!regionId) return next()
    let disabled: Set<string>
    try {
      disabled = await disabledRegionIds(req.scope)
    } catch {
      return next()
    }
    if (disabled.has(String(regionId))) {
      return next(new MedusaError(MedusaError.Types.NOT_ALLOWED, REGION_OFF_MESSAGE))
    }
    next()
  }
}

const CART_FIELDS = ["id", "region.id", "region.metadata", "shipping_address.country_code"]

const refusalForCart = async (container: MedusaContainer, cartId: string) => {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({ entity: "cart", fields: CART_FIELDS, filters: { id: cartId } })
  const cart = data[0] as CartLike | undefined
  if (!cart) return null
  return deliveryRefusal(cart, enabledDeliveryCountries(await loadRegions(container)))
}

/**
 * Před penězi a při dokončení: košík mimo zapnuté regiony nebo s doručením
 * jinam neprojde. Platební relace je poslední hrdlo před penězi (zaplatit
 * a pak neprojít by znamenalo vracet platbu); dokončení je pojistka pro
 * relace založené dřív.
 *
 * Selhává otevřeně: rozbitý dotaz nesmí zastavit prodej v Česku — Medusa
 * sama hlídá, že doručovací země patří regionu košíku.
 */
export const requireDeliveryCountry = (from: "cart" | "payment_collection") => {
  return async (req: MedusaRequest, _res: MedusaResponse, next: MedusaNextFunction) => {
    let refusal: string | null = null
    try {
      let cartId = req.params.id
      if (from === "payment_collection") {
        const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
        const { data } = await query.graph({
          entity: "cart_payment_collection",
          fields: ["cart_id"],
          filters: { payment_collection_id: req.params.id },
        })
        cartId = (data[0] as any)?.cart_id
      }
      if (cartId) refusal = await refusalForCart(req.scope, cartId)
    } catch (error) {
      logger(req).warn(`[doručení] kontrolu země doručení se nepodařilo provést: ${String(error)}`)
    }
    if (refusal) return next(new MedusaError(MedusaError.Types.NOT_ALLOWED, refusal))
    next()
  }
}
