import { Metadata } from "next"

import { getPageSeo } from "@lib/data/site-copy"
import { SUPPORT_PAGE } from "@modules/support/copy"
import SupportPage from "@modules/support/Podpora"

// Titulek a popis z bloku `podpora.seo`; tohle je záloha pro prázdné CMS.
export async function generateMetadata(): Promise<Metadata> {
  return getPageSeo(SUPPORT_PAGE, {
    title: "Podpora a kontakt",
    description:
      "Jak ti můžeme pomoct? Časté otázky, reklamace a vrácení, doprava a platba, pravidla a kontaktní formulář Family of Move.",
  })
}

/**
 * Podpora (prototyp 08-podpora-a-pravni-stranky, #podpora): hledání v otázkách
 * a pravidlech, kontakty a formulář (první), pod nimi témata. `?tema=`, `?aktivita=` a
 * `?produkt=` předvyplní formulář (viz `@modules/support/ContactForm/prefill`).
 */
export default async function Page(props: {
  params: Promise<{ countryCode: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const [{ countryCode }, searchParams] = await Promise.all([props.params, props.searchParams])

  return <SupportPage countryCode={countryCode} searchParams={searchParams} />
}
