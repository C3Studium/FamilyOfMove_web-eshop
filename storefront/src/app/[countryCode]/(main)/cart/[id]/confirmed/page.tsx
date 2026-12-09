import { Metadata } from "next"
import { notFound } from "next/navigation"
import { getMerchantIdentity } from "@lib/data/merchant"
import { getContactEmails, getPageContentFull } from "@lib/data/site-copy"
import { STUDIO_PREVIEW_ID } from "@lib/studio-preview/pages"
import { CartConfirmed } from "@modules/order/FomResult"

type Props = {
  params: Promise<{ id: string }>
}
export const metadata: Metadata = {
  title: "Objednávka potvrzena",
  description: "Objednávku máme, děkujeme.",
}

/* Návrat z brány po zaplacení: košík se dokončí na objednávku a přesměruje
   na její potvrzení (CartConfirmed, opakuje placeOrder). */
export default async function OrderConfirmedPage(props: Props) {
  const params = await props.params
  if (!params.id) {
    return notFound()
  }

  // Platba a objednávka → e-mail pro objednávky ze Studia (`global.kontakty`);
  // telefon zůstává údaj obchodu. Texty čekání z bloku `objednavka.overujeme`.
  const [merchant, { objednavky: orderEmail }, copy] = await Promise.all([
    getMerchantIdentity(),
    getContactEmails(),
    getPageContentFull("kosik"),
  ])

  return (
    <CartConfirmed
      id={params.id}
      block={copy["objednavka.overujeme"]}
      contact={{ supportEmail: orderEmail, supportPhone: merchant.phone }}
      preview={params.id === STUDIO_PREVIEW_ID}
    />
  )
}
