/**
 * Úvodní stránka — HERO (`#hero`): fotka hraná jako film, „Pohyb / Spojuje",
 * pravá lišta rychlého vstupu (5 dlaždic, klávesy 1–5) a běžící pás pod tím.
 *
 * Bloky Studia (prázdné CMS = texty prototypu, viz data.ts):
 *
 * `index.hero`
 * - `title`     → první řádek h1 („Pohyb")
 * - `headline`  → druhý řádek h1 („Spojuje")
 * - `image`     → hlavní fotka
 * - `items[]` podle `label`:
 *     `sub.1` / `sub.2` / `sub.3` → „Lidi" / „Místa" / „Příležitosti" (záběry 01–03)
 *     `real`    → „REAL PEOPLE / REAL SPACES / REAL PROGRESS" (zalomení řádku = nový řádek)
 *     `welcome` → štítek „Vítej zpět" (jen vracející se návštěvník)
 *     `resume`  → „Pokračuj:" (před názvem naposledy otevřené sekce)
 * - tlačítko `tlacitko.index.hero` → CTA („Přidej se", cíl `#aktivity`)
 *
 * `index.rychly-vstup`
 * - `title`     → „Rychlý vstup" (na telefonu jen poslední slovo, „vstup")
 * - `headline`  → titulek pro vracejícího se návštěvníka („Kam dnes?")
 * - `items[]` podle `label` `01`…`05`: `value` = název dlaždice, `note` = drobný řádek
 *   (cíle dlaždic drží kód: okna aktivit `#aktivita-…`, /aktuality, /store)
 * - `items[]` `klavesy` → „klávesy" (nápověda 1–5), `naposledy` → štítek „Naposledy"
 * - `gallery[0–4]` → fotky dlaždic ve stejném pořadí
 *
 * `index.ticker`
 * - `items[]` → slova běžícího pásu (`value`, jinak `label`)
 */

import { sameOriginMedia } from "@lib/util/cms-media"
import type { CopyBlocks } from "@lib/util/site-copy"
import { button } from "@lib/util/site-copy"

import HeroClient from "./HeroClient"
import { HERO_ALT, HERO_IMAGE, TILES, staleTile } from "./data"
import { heroShapes } from "./torn"

export default function HomeHero({ copy }: { copy: CopyBlocks }) {
  const hero = copy["index.hero"]
  const rail = copy["index.rychly-vstup"]
  const ticker = copy["index.ticker"]

  const photo = hero?.image?.url ? sameOriginMedia(hero.image.url) : HERO_IMAGE
  const photoAlt = hero?.image?.alt?.trim() || HERO_ALT
  const tilePhotos = TILES.map((t, i) => {
    const old = staleTile(t.k, rail?.items?.find((item) => item.label === `0${i + 1}`)?.value)
    const url = old ? null : rail?.gallery?.[i]?.url
    return url ? sameOriginMedia(url) : `/fom/home/hero/${t.k}.jpg`
  })

  return (
    <HeroClient
      hero={hero ?? null}
      rail={rail ?? null}
      ticker={ticker ?? null}
      cta={button(copy, "index.hero") ?? null}
      photo={photo}
      photoAlt={photoAlt}
      tilePhotos={tilePhotos}
      shapes={heroShapes(TILES.length)}
    />
  )
}
