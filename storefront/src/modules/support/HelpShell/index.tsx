import type { ReactNode } from "react"

import { getPageCopy } from "@lib/data/site-copy"

import { SUPPORT_PAGE } from "../copy"
import HelpFrame from "./HelpFrame"

/**
 * Rám stránek nápovědy a pravidel (prototyp 08-podpora-a-pravni-stranky):
 * plocha stránky, lišta záložek Podpora · Obchodní podmínky · GDPR · Cookies
 * · Reklamace · Doprava · FAQ a pod ní obsah stránky.
 *
 * Žije v layoutu skupiny `app/[countryCode]/(main)/(pomoc)`, takže se při
 * přechodu mezi záložkami neodmontuje — lišta stojí a vymění se jen obsah
 * (odjede a přijede, jako sekce účtu; viz `HelpFrame`). Každá záložka je
 * dál vlastní routa vykreslená na serveru (přímé odkazy, SEO, tisk).
 *
 * Bloky (Studio, stránka `podpora`):
 *   podpora.navigace
 *     items  popisek = klíč záložky (`podpora`, `obchodni-podminky`, `gdpr`,
 *            `cookies`, `reklamace`, `doprava`, `faq`), hodnota = text v liště
 *
 * Obsah (právní text, otázky) rám nemění — jen ho obklopí. `data-fom-page`
 * vypíná přechodný drátěný model (styles/wireframe.scss).
 */
export default async function HelpShell({ children }: { children: ReactNode }) {
  const blocks = await getPageCopy(SUPPORT_PAGE)

  return <HelpFrame block={blocks["podpora.navigace"] ?? null}>{children}</HelpFrame>
}
