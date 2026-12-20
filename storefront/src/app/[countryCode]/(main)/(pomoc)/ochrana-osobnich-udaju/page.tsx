import type { Metadata } from "next"

import { legalMetadata } from "@modules/legal/page-data"
import LegalView from "@modules/support/LegalView"

/* Zásady ochrany osobních údajů — znění ze sloučeného registru (Studio + repo, `@lib/legal/registry`). */
export const revalidate = 3600

export function generateMetadata(): Promise<Metadata> {
  return legalMetadata("ochrana-osobnich-udaju")
}

export default async function Page(props: { params: Promise<{ countryCode: string }> }) {
  const { countryCode } = await props.params

  return (
    <LegalView
      tab="gdpr"
      slug="ochrana-osobnich-udaju"
      countryCode={countryCode}
      presentation={{ eyebrow: "Soukromí", accent: "Vaše údaje zůstávají vaše." }}
    />
  )
}
