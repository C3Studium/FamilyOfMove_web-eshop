import { Metadata } from "next"
import { getFaq, getPageContentFull, getPageCopy, getPageSeo } from "@lib/data/site-copy"
import { SUPPORT_PAGE } from "@modules/support/copy"
import FaqPage from "@modules/support/Faq"
import { productTitle } from "@modules/support/product-title"

// Titulek a popis z bloku `dotazy.seo`; tohle je záloha pro prázdné CMS.
export async function generateMetadata(): Promise<Metadata> {
  return getPageSeo("dotazy", {
    title: "Časté otázky",
    description: "Rychlé odpovědi na otázky k e-shopu, kroužkům, táborům, platbám a účtu.",
  })
}

export default async function FAQPage(props: {
  params: Promise<{ countryCode: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const [{ countryCode }, searchParams] = await Promise.all([props.params, props.searchParams])
  const raw = searchParams.produkt
  const handle = (Array.isArray(raw) ? raw[0] : raw)?.slice(0, 120) || null

  /*
   * Otázky ze Studia (sekce FAQ — kategorie = dokument, otázky uvnitř;
   * záložně dokumenty `qna`), bloky `dotazy.*` kolem nich. Podoba FoM
   * (prototyp 08, #faq) v rámu nápovědy — viz `@modules/support/Faq`.
   * `?produkt=<handle>` (cena na dotaz) přidá nad otázky formulář dotazu.
   */
  const [copy, support, faq, title] = await Promise.all([
    getPageContentFull("dotazy"),
    getPageCopy(SUPPORT_PAGE),
    getFaq(),
    productTitle(countryCode, handle ?? undefined),
  ])

  return (
    <FaqPage
      copy={copy}
      support={support}
      faq={faq}
      produkt={handle ? { handle, title } : null}
    />
  )
}
