/**
 * Co e-shop FOM prodává (rozhodnutí Matěje 7. 12. 2026).
 *
 * E-shop FOM (zisková organizace) prodává jen merch / oblečení jako běžné zboží.
 * Z šablony ValeEcom proto v obchodě NEJSOU:
 *  - zakázky (výroba na zakázku, zadání, záloha/doplatek, poptávky),
 *  - cena po domluvě,
 *  - poškozené kusy (výprodej kusů s vadou, `metadata.clearance`).
 *
 * Vypnuté jsou na jednom místě — predikáty v `lib/util/commission.ts`
 * a `lib/util/price-on-request.ts` vrací `false` a vstupní místa v UI
 * (filtr „Poškozené" / „Zakázky", rámeček poškození a panel zakázky u výrobku)
 * se nevykreslí. Kód šablony zůstává, aby šel stav vrátit přepnutím.
 *
 * Kroužky, workshopy a tábory patří neziskovému spolku a řeší se zvlášť.
 */
export const FOM_SHOP = {
  madeToOrder: false,
  priceOnRequest: false,
  clearance: false,
} as const
