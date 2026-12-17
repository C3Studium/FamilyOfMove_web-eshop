import type { Metadata } from "next"

import { legalMetadata } from "@modules/legal/LegalPage"
import LegalView from "@modules/support/LegalView"
import ShippingPrices from "@modules/legal/ShippingPrices"
import PaymentLogos from "@modules/common/components/payment-logos"

/*
 * Doprava a platba — text ze sloučeného registru (Studio + repo), ceny NE z textu: kapitola
 * `cenik` dostane živý ceník z backendu (`GET /store/legal/shipping-prices`),
 * tedy totéž, co nabídne pokladna. Bez backendu se ukáže odkaz do košíku.
 */
export const revalidate = 3600

export function generateMetadata(): Promise<Metadata> {
  return legalMetadata("doprava-a-platba")
}

export default async function Page(props: { params: Promise<{ countryCode: string }> }) {
  const { countryCode } = await props.params

  return (
    <LegalView
      tab="doprava"
      slug="doprava-a-platba"
      countryCode={countryCode}
      presentation={{ code: "SERVIS · 04", eyebrow: "Od provozovny k vám", accent: "Zabalíme a pošleme." }}
      supplements={{
        cenik: <ShippingPrices countryCode={countryCode} />,
        // Loga plateb pod kapitolou „Jak můžete zaplatit" (znění dokumentu se nemění).
        "zpusoby-platby": <PaymentLogos label="Přijímáme" />,
      }}
    />
  )
}
