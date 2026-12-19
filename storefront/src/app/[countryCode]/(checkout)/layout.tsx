import { CONTACT_EMAILS_BLOCK, contactEmailsFrom } from "@lib/constants/contact"
import { ContactEmailsProvider } from "@lib/context/contact-emails"
import { texts } from "@lib/texts"
import { TextsProvider } from "@c3studium/valecms/texts"
import { getMerchantIdentity } from "@lib/data/merchant"
import { getPageContentFull, getPageCopy } from "@lib/data/site-copy"
import { getTexty } from "@lib/data/texty"
import { LEGAL_LINKS } from "@modules/checkout/components/legal-consent/labels"
import CheckoutHeader from "@modules/checkout/FomCheckout/Header"
import EditModeRemount from "@modules/common/components/cms-text/edit-remount"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import PlainShop from "@modules/common/components/plain-shop"
import { ContactDialogProvider } from "@modules/layout/ContactDialog"
import StreetScene from "@modules/street-scene"
import { SCENE_WORDS } from "@modules/street-scene/words"

import styles from "./styles/layout.module.scss"

/**
 * Rozvržení pokladny: zúžená hlavička (logo · zabezpečená pokladna · zpět do
 * košíku) místo celého chromu webu a tenká patička s právními odkazy.
 *
 * Poskytovatelé zůstávají jako dřív: kontaktní e-maily ze Studia, Texty
 * obchodu z administrace, kontaktní okno (pomoc u platby) a `PlainShop`
 * (obchod bez framer animací). `EditModeRemount` kvůli Studiu u stránky
 * s `loading.tsx`.
 */
export default async function CheckoutLayout({ children }: { children: React.ReactNode }) {
  const [merchant, globalCopy, texty, copy] = await Promise.all([
    getMerchantIdentity(),
    getPageCopy("global"),
    getTexty(),
    getPageContentFull("pokladna"),
  ])
  const dialogCopy = globalCopy["global.kontaktni-okno"]
  const contactEmails = contactEmailsFrom(globalCopy[CONTACT_EMAILS_BLOCK])

  return (
    <ContactEmailsProvider emails={contactEmails}>
      <TextsProvider texts={texts} saved={{ texty }}>
        <ContactDialogProvider merchant={merchant} copy={dialogCopy}>
          <div className={styles.root} data-fom-page="pokladna">
            {/* Pouliční scéna za pokladnou (prototyp fom-checkout) */}
            <StreetScene words={SCENE_WORDS.pokladna} />
            <CheckoutHeader uvod={copy["pokladna.uvod"]} />
            <main className={styles.main} data-testid="checkout-container" data-fom-content="">
              <EditModeRemount>
                <PlainShop>{children}</PlainShop>
              </EditModeRemount>
            </main>
            <footer className={styles.foot}>
              <span>© Family of Move</span>
              <nav aria-label="Právní informace">
                <LocalizedClientLink href={LEGAL_LINKS.terms}>Obchodní podmínky</LocalizedClientLink>
                <LocalizedClientLink href={LEGAL_LINKS.withdrawal}>Odstoupení od smlouvy</LocalizedClientLink>
                <LocalizedClientLink href={LEGAL_LINKS.complaints}>Reklamační řád</LocalizedClientLink>
                <LocalizedClientLink href={LEGAL_LINKS.privacy}>Ochrana osobních údajů</LocalizedClientLink>
                <LocalizedClientLink href={LEGAL_LINKS.shipping}>Doprava a platba</LocalizedClientLink>
              </nav>
            </footer>
          </div>
        </ContactDialogProvider>
      </TextsProvider>
    </ContactEmailsProvider>
  )
}
