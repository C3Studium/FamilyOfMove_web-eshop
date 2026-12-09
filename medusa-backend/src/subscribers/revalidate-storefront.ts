import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * Po každé změně katalogu zaklepat obchodu, ať zahodí uloženou podobu stránek.
 *
 * ## Proč
 *
 * Data obchodu se cachují na serveru Next.js. Bez tohohle by se nový výrobek,
 * balíček nebo sleva objevily zákazníkům až po vypršení cache — a to je nejen
 * dlouhé, ale hlavně nepředvídatelné. Naměřeno při zapínání prodeje bez skladu:
 * API u všech variant vracelo `allow_backorder: true`, ale mřížka ještě dlouho
 * hlásila „Prodáno".
 *
 * ## Co to NEdělá
 *
 * Nezasahuje do administrace — ta se obnovuje sama (`invalidateQueries`
 * v komponentách po každé změně). Tohle je čistě směrem k obchodu.
 *
 * ## Proč to nikdy nesmí shodit zápis
 *
 * Přeposlání je vedlejší efekt. Když obchod neběží, změní se adresa nebo se
 * zapomene tajemství, nesmí to shodit vytvoření výrobku — chyba se zaloguje
 * a jede se dál. Cache si nakonec vyprší sama; nedokončený zápis by se sám
 * nespravil.
 */

const CESTY_KATALOGU = [
  /* Výpis obchodu a úvodní stránka. */
  "/[countryCode]/store",
  "/[countryCode]",
  /*
   * Detail výrobku (8. 11. 2026). Chyběl, a byla to nejvíc vidět mezera:
   * majitelka změnila cenu, název nebo fotku, výpis se obnovil — a stránka
   * výrobku pořád ukazovala staré. `revalidatePath` se vzorem routy zahodí
   * všechny její stránky najednou, takže není co vyjmenovávat.
   */
  "/[countryCode]/products/[handle]",
  /* Kategorie a kolekce vypisují tytéž výrobky, takže stárnou stejně. */
  "/[countryCode]/categories/[...category]",
  "/[countryCode]/collections/[handle]",
]

/**
 * Sklad (30. 11. 2026). Objednávka o třech položkách vyrobí tři rezervace za
 * sebou a hromadná úprava skladu desítky událostí — obchodu stačí zaklepat
 * jednou. První událost proto naplánuje jedno klepnutí za dvě vteřiny a další
 * do té doby jen projdou. Ostatní události (výrobek, cena, sleva) chodí hned
 * jako dřív: tam majitelka čeká na výsledek u obrazovky.
 */
const UDALOST_SKLADU = /^(reservation-item|inventory-level)\./
const PRODLEVA_SKLADU_MS = 2000
let skladCeka = false

export default async function revalidateStorefront({
  container,
  event,
}: SubscriberArgs<unknown>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  const zaklad = (
    process.env.STOREFRONT_PUBLIC_URL ||
    process.env.MEDUSA_STOREFRONT_URL ||
    ""
  ).replace(/\/+$/, "")
  const tajemstvi = process.env.REVALIDATE_SECRET

  if (!zaklad || !tajemstvi) {
    /* Ve vývoji běžný stav: obchod nikam neposlouchá nebo tajemství není.
       Varovat jednou za událost stačí — chybu z toho dělat nelze. */
    logger.debug(
      "[revalidate] Přeskočeno — chybí STOREFRONT_PUBLIC_URL nebo REVALIDATE_SECRET."
    )
    return
  }

  if (UDALOST_SKLADU.test(event.name)) {
    if (skladCeka) return
    skladCeka = true
    await new Promise<void>((hotovo) => {
      const casovac = setTimeout(hotovo, PRODLEVA_SKLADU_MS)
      casovac.unref?.()
    })
    skladCeka = false
  }

  try {
    const odpoved = await fetch(`${zaklad}/api/revalidate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-revalidate-secret": tajemstvi,
      },
      body: JSON.stringify({ paths: CESTY_KATALOGU }),
      /* Krátký strop: tohle je úklid po zápisu, ne součást zápisu. */
      signal: AbortSignal.timeout(5000),
    })

    if (!odpoved.ok) {
      logger.warn(
        `[revalidate] Obchod odmítl obnovu po události ${event.name}: HTTP ${odpoved.status}.`
      )
      return
    }

    logger.info(`[revalidate] Obchod si po události ${event.name} obnoví katalog.`)
  } catch (chyba) {
    logger.warn(
      `[revalidate] Obnovu obchodu po události ${event.name} se nepodařilo vyžádat: ` +
        (chyba instanceof Error ? chyba.message : String(chyba))
    )
  }
}

export const config: SubscriberConfig = {
  /*
   * Co mění to, co je v obchodě vidět. Cena a sklad jsou tu schválně taky:
   * zákazníkovi je jedno, jestli se změnil výrobek nebo jen jeho cena — vidí
   * jednu a tutéž stránku.
   */
  event: [
    "product.created",
    "product.updated",
    "product.deleted",
    "product-variant.created",
    "product-variant.updated",
    "product-variant.deleted",
    "product-collection.created",
    "product-collection.updated",
    "product-collection.deleted",
    "product-category.created",
    "product-category.updated",
    "product-category.deleted",
    "promotion.created",
    "promotion.updated",
    "promotion.deleted",
    "price-list.created",
    "price-list.updated",
    "price-list.deleted",
    /*
     * Sklad (30. 11. 2026): objednávka kus zarezervuje, zrušení ho vrátí,
     * majitelka přepíše počet. Bez toho se „Prodáno“ a „Poslední kus“ ve výpisu
     * řídily jen lhůtou keše — proto se celý katalog četl každou minutu.
     */
    "reservation-item.created",
    "reservation-item.updated",
    "reservation-item.deleted",
    "inventory-level.created",
    "inventory-level.updated",
    "inventory-level.deleted",
  ],
  context: { subscriberId: "revalidate-storefront" },
}
