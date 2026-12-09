import { retrieveCart } from "@lib/data/cart"
import { retrieveCustomer } from "@lib/data/customer"
import { getPageContentFull, getPageSeo } from "@lib/data/site-copy"
import FomCart from "@modules/cart/FomCart"
import StreetScene from "@modules/street-scene"
import { SCENE_WORDS } from "@modules/street-scene/words"
import { Metadata } from "next"
import { notFound } from "next/navigation"

// Titulek a popis z bloku `kosik.seo`; tohle je záloha pro prázdné CMS.
export async function generateMetadata(): Promise<Metadata> {
  return getPageSeo("kosik", {
    title: "Košík",
    description: "Co máte v košíku.",
  })
}

type Props = {
  params: Promise<{ countryCode: string }>
}

export default async function Cart({ params }: Props) {
  const { countryCode } = await params

  const cart = await retrieveCart().catch((error) => {
    console.error(error)
    return notFound()
  })

  // Bloky košíku (`kosik.*`, viz modules/cart/FomCart) + globální + tlačítka.
  // Výpadek CMS = texty z kódu.
  const [customer, copy] = await Promise.all([retrieveCustomer(), getPageContentFull("kosik")])

  return (
    <>
      {/* Pouliční scéna za košíkem (prototyp fom-checkout) */}
      <StreetScene words={SCENE_WORDS.kosik} />
      <FomCart cart={cart} customer={customer} copy={copy} countryCode={countryCode} />
    </>
  )
}
