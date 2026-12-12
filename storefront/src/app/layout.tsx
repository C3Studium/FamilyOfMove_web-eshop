import SiteChrome from "@modules/layout/components/site-chrome"
import MotionPreferenceProvider from "@lib/context/MotionPreferenceProvider"
import EffectBudgetFlag from "@modules/layout/components/effect-budget-flag"
import ThemeBootFallback from "@modules/layout/components/theme-boot-fallback"
import ScrollResetOnRoute from "@lib/helpers/scrollResetOnRoute"
import SessionVersionWatch from "@modules/layout/components/session-version"
import { bootResetScript } from "@lib/util/session-version"
import { RELOAD_KEEPER_JS } from "@lib/util/reload-keeper"
import { POLYFILLS_JS, VIEWPORT_GUARD_JS } from "@lib/util/viewport-guard"
import { StateProvider } from "@lib/context/StateContext"
import { getBaseURL } from "@lib/util/env"
import { THEME_BOOT_JS } from "@lib/util/theme"
import { FX_BOOT_JS } from "@/fx/boot"
import FxHud from "@/fx/Hud"
import CookieNotice from "@modules/layout/CookieNotice"
import Analytics from "@modules/analytics"
import AhrefsAnalytics from "@modules/analytics/ahrefs-analytics"
import {
  consentDefaultScript,
  gaMeasurementId,
} from "@modules/analytics/consent-mode"
import { Metadata } from "next"
import { getLegalFacts } from "@lib/data/legal-facts"
import { LegalFactsProvider } from "@lib/legal/facts-context"
import "styles/globals.scss"
import StudioClient from "@c3studium/valecms/manage/appClient.jsx";
import { getSiteSeo, seoMetadata } from "@c3studium/valecms/server/site"
// `data-preload` (= PRELOAD_ATTR z @c3studium/valecms/motion) napřímo: celý
// vstup `motion` v serverovém layoutu táhne klientský createContext a RSC spadne.
const preloadHtmlProps = () => ({ "data-preload": "1" })

/* Sundá `data-preload`, když opona nikdy nenaběhla (viz <noscript> níž). */
const PRELOAD_FAILSAFE_JS = `(function(){var h=document.documentElement,s=Date.now();function k(){if(!h.hasAttribute("data-preload"))return;if(document.querySelector("[data-valecms-preloader]")&&Date.now()-s<15000){setTimeout(k,1000);return}h.removeAttribute("data-preload")}setTimeout(k,8000)})();`

/* Obrázek pro sdílení (WhatsApp, Messenger, X). Dřív app/opengraph-image.jpg —
   soubor v app/ má ale v Next přednost před vším, takže by obrázek nastavený
   ve Studiu (SEO a sdílení) nikdy nevyhrál. Teď je výchozí a Studio ho přepíše. */
const OG_DEFAULT = {
  url: "/og-default.jpg",
  alt: "Family of Move",
}

const baseMetadata: Metadata = {
  openGraph: { images: [OG_DEFAULT] },
  twitter: { card: "summary_large_image", images: [OG_DEFAULT.url] },
  metadataBase: new URL(getBaseURL()),
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "16x16 32x32 48x48" },
      { url: "/icon-192.png", type: "image/png", sizes: "192x192" },
      { url: "/icon-512.png", type: "image/png", sizes: "512x512" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  // Every page inherits the brand suffix; pages that are the brand itself opt out
  // with `title: { absolute: … }`.
  title: {
    default: "Family of Move",
    template: "%s | Family of Move",
  },
  description: "Family of Move — parkourové kroužky, tábory, workshopy, komunita a merch.",
  /* Ověření vlastnictví webu v Ahrefs — značka v <head>, sama nic neměří. */
  ...(process.env.NEXT_PUBLIC_AHREFS_VERIFICATION
    ? { verification: { other: { "ahrefs-site-verification": process.env.NEXT_PUBLIC_AHREFS_VERIFICATION } } }
    : {}),
}

/* SEO ze Studia (SEO a sdílení) nad metadaty z kódu: přepíše jen to, co je ve
   Studiu vyplněné — prázdný dokument nechá web přesně jako dřív. */
export async function generateMetadata(): Promise<Metadata> {
  try {
    return seoMetadata(await getSiteSeo(), null, baseMetadata)
  } catch {
    return baseMetadata
  }
}

export default async function RootLayout(props: { children: React.ReactNode }) {
  const uklidPoStareVerzi = bootResetScript()
  // Právní údaje obchodu (administrace → „Právní údaje", cache 60 s) pro
  // klientské komponenty hluboko ve stromu — předsmluvní informace v pokladně
  // a v rychlém nákupu, právní sekce Dotazů. Viz `@lib/legal/facts-context`.
  const legalFacts = await getLegalFacts()
  // Výchozí stav Google Consent Mode (vše zakázané). Prázdné, když měření
  // nemá ID — pak se nevloží nic. Viz `@modules/analytics`.
  const vychoziSouhlas = consentDefaultScript(
    gaMeasurementId(process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID)
  )

  return (
    /* suppressHydrationWarning: skript výšky okna (viewport-guard) píše na
       <html> proměnné --shop-vh ještě před hydratací — patří jen tomuto prvku. */
    /* `preloadHtmlProps()` = data-preload="1": opona ValeCMS schová `main`
       od prvního snímku, ještě před JavaScriptem. Nad /studio se Preloader
       nevykresluje, takže tam chybí i jeho CSS a atribut nic nedělá. */
    <html lang="cs" data-mode="light" {...preloadHtmlProps()} suppressHydrationWarning>
      <body>
        {/* Doplňky funkcí pro starší prohlížeče — jako ÚPLNĚ první, ještě
            před kódem Next.js (lib/util/viewport-guard, 20. 11. 2026). */}
        <script dangerouslySetInnerHTML={{ __html: POLYFILLS_JS }} />
        {/* Světlý / tmavý vzhled před prvním vykreslením (lib/util/theme). */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_JS }} />
        {/* Výkonový režim z cookie ještě před prvním vykreslením (src/fx). */}
        <script dangerouslySetInnerHTML={{ __html: FX_BOOT_JS }} />
        {/* Úklid po předchozí verzi obchodu. Musí běžet dřív než cokoli
            jiného na stránce, proto je to vložený skript a ne komponenta:
            aplikace se tak nikdy nedostane ke stavu po verzi, která už
            neběží. Viz `@lib/util/session-version`. */}
        {uklidPoStareVerzi ? (
          <script dangerouslySetInnerHTML={{ __html: uklidPoStareVerzi }} />
        ) : null}
        {/* Strážce obnovení po nové verzi: uloží rozepsaná pole, obnoví
            stránku a pole vrátí (lib/util/reload-keeper, 18. 11. 2026). */}
        <script dangerouslySetInnerHTML={{ __html: RELOAD_KEEPER_JS }} />
        {/* Telefony, hlavně iPhone a starší Safari: bez přiblížení při psaní,
            spodní lišta nad sbalenou lištou Safari, klávesnice se zavře
            ťuknutím mimo pole (lib/util/viewport-guard, 19. 11. 2026). */}
        <script dangerouslySetInnerHTML={{ __html: VIEWPORT_GUARD_JS }} />
        {/* Pojistky opony (data-preload schovává `main` už z HTML):
            bez JavaScriptu ji zruší <noscript>; když JS spadne dřív, než se
            opona připojí (chyba hydratace, nedostupný chunk), sundá atribut
            tenhle skript — po 8 s bez opony na stránce, nejpozději po 15 s. */}
        <noscript>
          <style>{`html[data-preload]{overflow:auto!important}html[data-preload] main,html[data-preload] [data-motion-hold]{opacity:1!important;pointer-events:auto!important}`}</style>
        </noscript>
        <script dangerouslySetInnerHTML={{ __html: PRELOAD_FAILSAFE_JS }} />
        {vychoziSouhlas ? (
          <script
            id="shop-consent-default"
            dangerouslySetInnerHTML={{ __html: vychoziSouhlas }}
          />
        ) : null}
        <SessionVersionWatch />
        <ScrollResetOnRoute />
        {/* Stamps the effect budget on <html> for every page, including the ones that render
            outside the (main) layout and have no shader of their own. */}
        <EffectBudgetFlag />
        <FxHud />
        {/* Vzhled i tam, kde vložené skripty neproběhly (404 uvnitř skupiny). */}
        <ThemeBootFallback />
        <MotionPreferenceProvider>
          {/* Lišta souhlasu s cookies — JEDNOU pro celý web, ne v layoutu
              každé skupiny. Tak funguje „Nastavení cookies" z patičky i v
              pokladně a v rychlém nákupu a lišta se při přechodu z obchodu do
              pokladny nepřipojuje znovu. Před obsahem stránky, aby k ní
              klávesnice došla jako k první. Nad /studio se nevykreslí. */}
          <CookieNotice />
          <StateProvider>
            <LegalFactsProvider facts={legalFacts}>
              {/* Rám stránky a plynulé scrollování — obojí vynechané nad
                  /studio, kde je to aplikace, ne stránka. Viz komponentu. */}
              {/* StudioClient OBALUJE stránku (valecms ≥ 0.1.53): stránky
                  s loading.tsx mají pak v „Upravit kontent" anotace. Mimo
                  rám Studia je to holý Fragment. */}
              <SiteChrome>
                <StudioClient>{props.children}</StudioClient>
              </SiteChrome>
            </LegalFactsProvider>
          </StateProvider>
        </MotionPreferenceProvider>
        {/* Google Analytics — jen s ID v prostředí a se souhlasem. */}
        <Analytics />
        {/* Ahrefs Web Analytics — se souhlasem, mimo stránky s tokenem a účet. */}
        <AhrefsAnalytics />
      </body>
    </html>
  )
}
