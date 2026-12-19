import { Metadata } from "next"

import { listCartOptions, retrieveCart } from "@lib/data/cart"
import { retrieveCustomer } from "@lib/data/customer"
import { getBaseURL } from "@lib/util/env"
import { StoreCartShippingOption } from "@medusajs/types"
import CartMismatchBanner from "@modules/layout/components/cart-mismatch-banner"
import FomChrome from "@modules/layout/FomChrome"
import { getFooterDownloads } from "@modules/layout/Footer/data"
import { getMerchantIdentity } from "@lib/data/merchant"
import { getPageCopy } from "@lib/data/site-copy"
import { ContactDialogProvider } from "@modules/layout/ContactDialog"
import { CopyProvider } from "@modules/common/components/cms-text/copy-context"
import { ContactEmailsProvider } from "@lib/context/contact-emails"
import { texts } from "@lib/texts"
import { TextsProvider } from "@c3studium/valecms/texts"
import { getTexty } from "@lib/data/texty"
import { CONTACT_EMAILS_BLOCK, contactEmailsFrom } from "@lib/constants/contact"
import EditModeRemount from "@modules/common/components/cms-text/edit-remount"
import AdminBar from "@modules/layout/AdminBar"

export const metadata: Metadata = {
  metadataBase: new URL(getBaseURL()),
}

import ShopBanner from "@modules/layout/components/shop-banner"
import { getShopStatus } from "@lib/data/shop-status"

export default async function PageLayout(props: { children: React.ReactNode }) {
  /*
   * Všechna čtení naráz (dřív osm za sebou — každá stránka čekala na součet).
   * Jen možnosti dopravy potřebují košík, jdou hned po něm, souběžně se zbytkem.
   * Data drží svou cache (fetch `revalidate` + tagy, React `cache`).
   *
   *   footerDownloads  „Ke stažení" v patičce: PDF platných znění + soubory ze Studia
   *   globalCopy       globální bloky (`global.*`) — texty chromu, kontaktní okno,
   *                    e-maily a seznam sociálních sítí
   *   texty            texty obchodu z administrace (věty u výrobku, v košíku, v pokladně)
   */
  const cartAndShipping = retrieveCart().then(async (cart) => {
    let shippingOptions: StoreCartShippingOption[] = []
    if (cart) {
      try {
        const { shipping_options } = await listCartOptions()
        shippingOptions = shipping_options
      } catch (e) {
        console.error("Failed to load shipping options for layout:", e)
      }
    }
    return { cart, shippingOptions }
  })
  const [customer, { cart, shippingOptions }, merchant, footerDownloads, shopStatus, globalCopy, texty] =
    await Promise.all([
      retrieveCustomer(),
      cartAndShipping,
      getMerchantIdentity(),
      getFooterDownloads(),
      getShopStatus(),
      getPageCopy("global"),
      getTexty(),
    ])

  /*
   * Texty košíku napříč webem (doprava zdarma na stránce košíku, propojení
   * košíku s účtem) a hledání. Kontextem, ne propem — viz `CopyProvider`.
   * Chrome (`FomChrome`) si své bloky bere z `globalCopy` přímo.
   */
  const chromeCopy = {
    "global.kosik": globalCopy["global.kosik"],
    "global.hledani": globalCopy["global.hledani"],
  }

  /*
   * Kontaktní e-maily ze Studia (dotazy × objednávky a zakázky) pro klientské
   * komponenty — úprava objednávky, odstoupení, kontaktní okno, patička.
   * Z téhož čtení bloku `global` jako zbytek layoutu, žádný dotaz navíc.
   */
  const contactEmails = contactEmailsFrom(globalCopy[CONTACT_EMAILS_BLOCK])

  /*
   * Chrome Family of Move (`FomChrome`): hlavička nad stránkou, pod ní lišta
   * FAQ s patičkou, rychlý vstup, spodní lišta telefonu a okna (menu,
   * hledání, účet, košík). Nahradil dřívější `Navbar` + `Footer` (složky
   * zůstávají, jinde se z nich ještě importuje). Doprava zdarma je teď
   * v šuplíku košíku — vyskakovací `FreeShippingPriceNudge` se tu už nekreslí.
   */
  return (
    <ContactEmailsProvider emails={contactEmails}>
    <TextsProvider texts={texts} saved={{ texty }}>
    <ContactDialogProvider merchant={merchant} copy={globalCopy["global.kontaktni-okno"]}>
      <CopyProvider blocks={chromeCopy}>
        <ShopBanner status={shopStatus} />
        <FomChrome
          cart={cart}
          customer={customer}
          shippingOptions={shippingOptions}
          copy={globalCopy}
          merchant={merchant}
          downloads={footerDownloads}
        >
          {customer && cart && (
            <CartMismatchBanner customer={customer} cart={cart} />
          )}
          {/* Ve Studiu jednou přemountovat, ať stránky s `loading.tsx` dostanou
              anotace pro klikací úpravy — viz komponentu. Návštěvník nic nepozná. */}
          <EditModeRemount>{props.children}</EditModeRemount>
        </FomChrome>
        {/* Lišta cookies je v kořenovém layoutu (app/layout.tsx), jednou pro
            celý web — i pro pokladnu a rychlý nákup. */}
        {/* Renders nothing at all for a normal visitor — see the module. */}
        <AdminBar />
      </CopyProvider>
    </ContactDialogProvider>
    </TextsProvider>
    </ContactEmailsProvider>
  )
}
