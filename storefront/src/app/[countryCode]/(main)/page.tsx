import { Metadata } from "next"

import { getClubReviews } from "@lib/data/club-reviews"
import { listProducts } from "@lib/data/products"
import { getRegion } from "@lib/data/regions"
import { getPageContentFull, getPageSeo } from "@lib/data/site-copy"
import { sectionEnabled } from "@lib/util/site-copy"
import HomeActivities from "@modules/home/Activities"
import HomeHero from "@modules/home/Hero"
import HomeProof from "@modules/home/Proof"
import Chapter from "@modules/home/Scroll/Chapter"
import HomeStage from "@modules/home/Scroll/HomeStage"
import HomeShopCta from "@modules/home/ShopCta"
import HomeTeam from "@modules/home/Team"

// Titulek a popis z bloku `index.seo`; tohle je záloha pro prázdné CMS.
export async function generateMetadata(): Promise<Metadata> {
  return getPageSeo("index", {
    title: "Family of Move · Parkour, komunita, tábory",
    absolute: true,
    description:
      "Family of Move — parkourové kroužky, tábory, workshopy a komunita. Pohyb spojuje lidi, místa a příležitosti.",
  })
}

/**
 * Hlavní stránka Family of Move (prototyp 01-hlavni-stranka).
 *
 * Sekce: hero + rychlý vstup, aktivity, tým, čísla / psali o nás / recenze
 * (pořadí klient 19. 12. 2026), výzva e-shopu. Sekce služeb z prototypu na stránce není (rozhodnutí klienta
 * 3. 12. 2026; modul `home/Services` zůstává). Texty a fotky drží Studio
 * (bloky `index.*` — klíče u každé sekce), recenze klubu typ `review`,
 * výrobky Medusa. Prázdné CMS není chyba: každá sekce má výchozí obsah v kódu.
 *
 * Přepínače sekcí: položky bloku `index.sections` (`hero`, `proof`,
 * `tym`, `aktivity`, `eshop`) s hodnotou `false` sekci schovají; chybějící =
 * zapnuto.
 *
 * Kotvy sekcí (`#tym`, `#aktivity`…) míří z menu. Odkazy na jednotlivé
 * aktivity (`data-activity`) otevírají okno aktivity, ne kotvu.
 *
 * Sekce jsou kapitoly jednoho celku (`modules/home/Scroll`): na desktopu se
 * na konci zastaví, ustoupí a přes ně vyjede další; mezi nimi je scéna
 * v pozadí, která mění tón podle sekce (`tone`). Na telefonu pod sebou.
 */
export default async function Home(props: { params: Promise<{ countryCode: string }> }) {
  const { countryCode } = await props.params
  const region = await getRegion(countryCode)
  if (!region) return null

  const [copy, reviews, products] = await Promise.all([
    getPageContentFull("index"),
    getClubReviews(),
    listProducts({ countryCode, queryParams: { limit: 6, order: "-created_at" } })
      .then(({ response }) => response.products)
      .catch(() => []),
  ])
  const sections = copy["index.sections"]
  const on = (key: string) => sectionEnabled(sections, key)

  // Čísla se nalepí přes kapitolu před sebou — ta proto musí na konci stát (`stay`).
  const beforeProof = (key: string) => on("proof") && ["tym", "aktivity", "hero"].find(on) === key

  // Kapitoly v pořadí; poslední zapnutá jen dojede (nepředává, pod ní je patička).
  const chapters = [
    on("hero") && {
      key: "hero",
      nav: "Úvod",
      tone: "light" as const,
      // Odjede normálním scrollem, aktivity jdou hned pod ní.
      exit: beforeProof("hero") ? ("stay" as const) : ("scroll" as const),
      node: <HomeHero copy={copy} />,
    },
    on("aktivity") && {
      key: "aktivity",
      nav: "Aktivity",
      shot: "Aktivity",
      tone: "light" as const,
      // Přijede normálním scrollem pod úvodem, zastaví a karty doskáčou po obloucích (Activities/useCardFlight).
      enter: "rise" as const,
      // Za řadou karet kamera přejede doprava na tým (Scroll/Pan.tsx).
      exit: on("tym") ? ("pan" as const) : beforeProof("aktivity") ? ("stay" as const) : ("scroll" as const),
      node: <HomeActivities copy={copy} />,
    },
    on("tym") && {
      key: "tym",
      nav: "Tým",
      shot: "Tým",
      tone: "auto" as const,
      // Přijede zprava vedle aktivit; nástup si pak dělá sama (Team/useTeamWall).
      enter: on("aktivity") ? ("pan" as const) : undefined,
      // Po nástupu týmu stojí, čísla se přes něj nalepí jako plakát (Scroll/Paste.tsx).
      exit: beforeProof("tym") ? ("stay" as const) : ("scroll" as const),
      label: "Tým · od 2012",
      node: <HomeTeam copy={copy} />,
    },
    on("proof") && {
      key: "proof",
      nav: "Čísla",
      shot: "Čísla",
      tone: "light" as const,
      // Nalepí se přes tým jako plakát, části se pak plácnou na zeď (Scroll/Paste.tsx, Proof/useProofBeats).
      enter: "paste" as const,
      // Po plácání zdi prostě odjede nahoru, e-shop přijede pod ní (bez překrytí).
      exit: "scroll" as const,
      node: <HomeProof copy={copy} reviews={reviews} />,
    },
    on("eshop") && {
      key: "eshop",
      nav: "E-shop",
      tone: "dark" as const,
      node: <HomeShopCta copy={copy} products={products} />,
    },
  ].filter((c) => !!c)

  return (
    <HomeStage>
      {chapters.map((c, i) => (
        <Chapter
          key={c.key}
          tone={c.tone}
          end={i === chapters.length - 1}
          exit={"exit" in c ? c.exit : undefined}
          enter={"enter" in c ? c.enter : undefined}
          label={"label" in c ? c.label : undefined}
          shot={"shot" in c ? c.shot : undefined}
          navName={c.nav}
        >
          {c.node}
        </Chapter>
      ))}
    </HomeStage>
  )
}
