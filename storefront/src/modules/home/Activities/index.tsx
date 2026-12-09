/**
 * Aktivity — „Čemu se věnujeme" (úvodní stránka, kotva `#aktivity`).
 *
 * Bloky (Studio):
 *   index.aktivity
 *     title      nadpis h2 („Čemu se věnujeme")
 *     accent[0]  podtržené slovo nadpisu („věnujeme"; výchozí = poslední slovo)
 *     items:
 *       kicker   malý řádek nad nadpisem („Aktivity · 5 možností");
 *                smí obsahovat {pocet} nebo {moznosti} (počet karet)
 *       sub      věta pod nadpisem (value) + zvýrazněná část (note, „přes 120 dětí")
 *       start    lístek na první kartě („nový? začni tady ↓")
 *   index.aktivity-karty
 *     items      jedna položka = jedna karta:
 *                label = název, value = krátký popis,
 *                note = údaje „věk | kdy | kde | cena" (svislítko dělí),
 *                lead = odkaz (výchozí /podpora)
 *     gallery    fotky karet v pořadí položek
 *   tlacitko.index.aktivity
 *     „Všechny aktivity →" (výchozí odkaz /podpora)
 *
 * Prázdné CMS = texty a karty z prototypu. Přání ručním písmem („Chci partu")
 * a text tlačítka po najetí („Přidat se") patří k aktivitě podle názvu.
 */

import type { CopyBlocks } from "@lib/util/site-copy"
import { button, buttonHref, buttonLabel } from "@lib/util/site-copy"

import Activities from "./Activities"

export default function HomeActivities({ copy }: { copy: CopyBlocks }) {
  return (
    <Activities
      block={copy["index.aktivity"]}
      cards={copy["index.aktivity-karty"]}
      button={button(copy, "index.aktivity")}
      buttonLabel={buttonLabel(copy, "index.aktivity", "Všechny aktivity →")}
      buttonHref={buttonHref(copy, "index.aktivity", "/podpora")}
    />
  )
}
