import { Metadata } from "next"
import { notFound } from "next/navigation"

import { getMerchantIdentity } from "@lib/data/merchant"
import { getContactEmails, getPageContentFull } from "@lib/data/site-copy"
import { retrieveOrder } from "@lib/data/orders"
import CartPaymentWatcher from "@modules/cart/components/cart-payment-watcher"
import { STUDIO_PREVIEW_ID } from "@lib/studio-preview/pages"
import { CartPending } from "@modules/order/FomResult"

type Props = {
  params: Promise<{ id: string }>
}

export const metadata: Metadata = {
  title: "Čekáme na potvrzení platby",
  description: "Objednávku máme, čekáme jen na potvrzení platby.",
}

export default async function PaymentPendingPage(props: Props) {
  const { id } = await props.params

  if (!id) {
    return notFound()
  }

  // The ComGate return URL carries the cart id; an order may or may not exist for it yet.
  const [order, merchant, { objednavky: orderEmail }, copy] = await Promise.all([
    retrieveOrder(id).catch(() => null),
    getMerchantIdentity(),
    getContactEmails(),
    // Bloky `objednavka.ceka` a `objednavka.zruseno` (bez objednávky = nezaplaceno).
    getPageContentFull("kosik"),
  ])

  return (
    <>
      {/* Zaplaceno → objednávka, zrušeno → „nezaplaceno", hned (ne až po dohledu). */}
      {id !== STUDIO_PREVIEW_ID ? <CartPaymentWatcher cartId={id} onCanceled="canceled-page" /> : null}
      <CartPending
        block={copy["objednavka.ceka"]}
        canceledBlock={copy["objednavka.zruseno"]}
        reference={id}
        orderNumber={order?.display_id ? `#${order.display_id}` : undefined}
        contact={{ supportEmail: orderEmail, supportPhone: merchant.phone }}
      />
    </>
  )
}
