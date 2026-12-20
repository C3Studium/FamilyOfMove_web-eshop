import { Metadata } from "next"
import { redirect } from "next/navigation"

import { retrieveCart } from "@lib/data/cart"
import { retrieveCustomer } from "@lib/data/customer"
import { getProductionPaymentMode } from "@lib/data/made-to-order"
import { getPageContentFull, getPageSeo } from "@lib/data/site-copy"
import { cartNeedsVoucherSetup, GIFT_VOUCHER_SETUP_ID } from "@lib/util/gift-voucher-setup"
import FomCheckout from "@modules/checkout/FomCheckout"
import { POKLADNA_BLOCKS } from "@modules/checkout/FomCheckout/copy"
import EmptyCheckout from "@modules/checkout/FomCheckout/Empty"

// Titulek a popis z bloku `pokladna.seo`; tohle je záloha pro prázdné CMS.
export async function generateMetadata(): Promise<Metadata> {
  return getPageSeo("pokladna", {
    title: "Pokladna",
    description: "Dokončení objednávky — kontakt, doprava, platba a souhrn.",
  })
}

/**
 * Pokladna (`/checkout?step=address|delivery|brief|payment|review`).
 *
 * Kroky, souhrn a texty: `@modules/checkout/FomCheckout` (bloky Studia
 * `pokladna.*` jsou popsané tam). Bez zboží skica prázdného košíku s cestou do
 * obchodu, nenastavený dárkový poukaz zpátky do košíku.
 */
export default async function Checkout(props: { params: Promise<{ countryCode: string }> }) {
  const { countryCode } = await props.params
  const cart = await retrieveCart()
  if (!cart?.items?.length) {
    const copy = await getPageContentFull("pokladna")
    return <EmptyCheckout block={copy[POKLADNA_BLOCKS.prazdno]} />
  }

  /* Hodnotu a podobu dárkového poukazu volí zákazník v košíku; pokladna na
     to pole nemá a backend by takový košík nedokončil (30. 10. 2026). */
  if (cartNeedsVoucherSetup(cart as never)) {
    redirect(`/${countryCode}/cart#${GIFT_VOUCHER_SETUP_ID}`)
  }

  const [customer, productionMode, copy] = await Promise.all([
    retrieveCustomer(),
    // Jeden `no-store` dotaz sdílený kroky i souhrnem.
    getProductionPaymentMode(cart.id),
    getPageContentFull("pokladna"),
  ])

  return (
    <FomCheckout
      cart={cart}
      customer={customer}
      countryCode={countryCode}
      productionMode={productionMode ?? null}
      copy={copy}
    />
  )
}
