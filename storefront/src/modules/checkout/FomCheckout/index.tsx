/**
 * Pokladna Family of Move — kroky 02 Kontakt → 03 Doručení → 04 Platba →
 * 05 Souhrn (prototyp 06-kosik-a-pokladna; telefon/tablet 11-telefon-a-tablet/checkout).
 *
 * Serverová část: načte data pokladny (`data.ts` — doprava, platby, ComGate,
 * dobírka, omezení, výrobní lhůty) a předá je klientskému `Shell`.
 *
 * Studio (getPageContentFull("pokladna")) — bloky a položky:
 *   pokladna.uvod    zpet, bezpecne                       (hlavička v layoutu)
 *   pokladna.kroky   kontakt.otazka, kontakt.text, adresa.nadpis, adresa.firma,
 *                    doprava.oboci, doprava.otazka, platba.otazka, platba.pomoc,
 *                    platba.napis, platba.odpoved, souhrn.otazka, souhrn.text,
 *                    souhrn.poznamka
 *   pokladna.souhrn  nadpis, upravit, vraceni, doprava
 * Výchozí texty v `copy.ts` (prototyp). Souhlasy, předsmluvní informace,
 * tlačítko objednávky a věty o platbě se ve Studiu neupravují (právo).
 */
import type { HttpTypes } from "@medusajs/types"

import type { ProductionPaymentMode } from "@lib/util/made-to-order"
import type { CopyBlocks } from "@lib/util/site-copy"

import { POKLADNA_BLOCKS } from "./copy"
import { loadCheckoutData } from "./data"
import CheckoutShell from "./Shell"

export default async function FomCheckout({
  cart,
  customer,
  countryCode,
  productionMode,
  copy,
}: {
  cart: HttpTypes.StoreCart
  customer: HttpTypes.StoreCustomer | null
  countryCode: string
  productionMode: ProductionPaymentMode | null
  copy: CopyBlocks
}) {
  const data = await loadCheckoutData({ cart, countryCode, productionMode })
  if (!data) return null

  return (
    <CheckoutShell
      cart={cart}
      customer={customer}
      countryCode={countryCode}
      productionMode={productionMode}
      data={data}
      blocks={{
        kroky: copy[POKLADNA_BLOCKS.kroky],
        souhrn: copy[POKLADNA_BLOCKS.souhrn],
      }}
    />
  )
}
