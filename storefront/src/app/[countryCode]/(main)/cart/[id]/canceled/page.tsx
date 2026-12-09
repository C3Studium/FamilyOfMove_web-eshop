import CartPaymentWatcher from "@modules/cart/components/cart-payment-watcher"
import { STUDIO_PREVIEW_ID } from "@lib/studio-preview/pages"
import { getMerchantIdentity } from "@lib/data/merchant"
import { getContactEmails, getPageContentFull } from "@lib/data/site-copy"
import { CartCanceled } from "@modules/order/FomResult"
import { Metadata } from "next"
import { notFound } from "next/navigation"

type Props = {
  params: Promise<{ id: string; countryCode: string }>
}
export const metadata: Metadata = {
  title: "Platba nebyla dokončena",
  description: "Vraťte se a objednávku v klidu dokončete.",
}

export default async function PaymentCanceledPage(props: Props) {
  const params = await props.params
  const cart = params.id

  if (!cart) {
    return notFound()
  }

  // Texty stavu z bloku `objednavka.zruseno`; výpadek CMS = texty z kódu.
  const [copy, merchant, { objednavky: orderEmail }] = await Promise.all([
    getPageContentFull("kosik"),
    getMerchantIdentity(),
    getContactEmails(),
  ])

  return (
    <>
      <CartCanceled
        block={copy["objednavka.zruseno"]}
        contact={{ supportEmail: orderEmail, supportPhone: merchant.phone }}
      />
      {/* Zaplatil jinde (nová platba v jiné záložce) → rovnou na objednávku. */}
      {cart !== STUDIO_PREVIEW_ID ? <CartPaymentWatcher cartId={cart} /> : null}
    </>
  )
}
