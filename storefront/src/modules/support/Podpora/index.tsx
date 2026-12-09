/**
 * Podpora (`/podpora`) — prototyp 08-podpora-a-pravni-stranky, pohled #podpora.
 *
 * Bloky (Studio, stránka `podpora`; prázdné CMS = texty prototypu):
 *   podpora.hero       title = nadpis („Podpora"), accent[0] + accent[1] = ručně
 *                      psaný řádek a jeho zvýrazněný konec („jak ti můžeme" / „pomoct?")
 *   podpora.hledani    title = popisek pole, headline = vzor v poli,
 *                      accent[] = rychlá slova pod polem,
 *                      položka `prazdne` = věta, když se nic nenajde
 *   podpora.temata     title = nadpis sekce („Témata"); items = dlaždice:
 *                      label = klíč ikony (faq, reklamace, doprava, obchodni-podminky,
 *                      gdpr, cookies, ucet, tabory), value = název, note = popis, lead = odkaz
 *   podpora.kontakt    title = „Napiš nám", headline = drobný text vedle nadpisu;
 *                      položky email.poznamka · telefon.poznamka (otevírací doba) ·
 *                      osobne · osobne.poznamka · tip
 *   podpora.formular   texty formuláře — viz `ContactForm`
 *   podpora.navigace   lišta záložek — viz `HelpShell`
 *   podpora.seo        titulek a popis (route `generateMetadata`)
 *
 * Kontakty nejsou v textech: e-mail pro dotazy je `global.kontakty`
 * (`getContactEmails`), telefon, název, adresa a IČO jsou právní údaje
 * obchodu (`getMerchantIdentity`) — stejné jako na dokladech a v patičce.
 * Hledání prochází otázky FAQ (tentýž zdroj jako `/dotazy`) a kapitoly
 * platných právních dokumentů.
 */

import { getContactEmails, getFaq, getPageContentFull, getPageCopy } from "@lib/data/site-copy"
import { getMerchantIdentity } from "@lib/data/merchant"

import { prefillFrom } from "../ContactForm/prefill"
import { productTitle } from "../product-title"
import { resolveFaq } from "../Faq/data"
import HelpShell from "../HelpShell"
import { buildSearchIndex } from "../search-index"
import { SUPPORT_PAGE } from "../copy"
import { topicsFrom } from "./data"
import PodporaClient from "./PodporaClient"

type SearchParams = Record<string, string | string[] | undefined>
export default async function SupportPage({
  countryCode,
  searchParams,
}: {
  countryCode: string
  searchParams: SearchParams
}) {
  const produkt = Array.isArray(searchParams.produkt) ? searchParams.produkt[0] : searchParams.produkt

  const [copy, faqCms, dotazy, merchant, emails, title] = await Promise.all([
    getPageContentFull(SUPPORT_PAGE),
    getFaq(),
    getPageCopy("dotazy"),
    getMerchantIdentity(),
    getContactEmails(),
    productTitle(countryCode, produkt),
  ])

  const faq = resolveFaq(faqCms, dotazy["dotazy.otazky"])
  const index = await buildSearchIndex(faq.list)

  return (
    <HelpShell current="podpora" page="podpora" copy={copy}>
      <PodporaClient
        hero={copy["podpora.hero"] ?? null}
        search={copy["podpora.hledani"] ?? null}
        topicsBlock={copy["podpora.temata"] ?? null}
        topics={topicsFrom(copy["podpora.temata"])}
        contact={copy["podpora.kontakt"] ?? null}
        form={copy["podpora.formular"] ?? null}
        index={index}
        channels={{
          email: emails.dotazy,
          phone: merchant.phone,
          phoneDial: merchant.phoneDial,
          name: merchant.name,
          address: merchant.address,
          ico: merchant.registrationNumber,
        }}
        prefill={prefillFrom(searchParams, title)}
      />
    </HelpShell>
  )
}
