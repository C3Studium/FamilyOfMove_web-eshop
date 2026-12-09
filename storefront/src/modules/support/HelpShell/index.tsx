import type { ReactNode } from "react"

import { getPageCopy } from "@lib/data/site-copy"
import type { CopyBlocks } from "@lib/util/site-copy"

import { SUPPORT_PAGE } from "../copy"
import type { HelpTab } from "../tabs"
import HelpNav from "./HelpNav"
import s from "./style.module.scss"

/**
 * Rám stránek nápovědy a pravidel (prototyp 08-podpora-a-pravni-stranky):
 * plocha stránky, lišta záložek Podpora · Obchodní podmínky · GDPR · Cookies
 * · Reklamace · Doprava · FAQ a pod ní obsah stránky.
 *
 * Bloky (Studio, stránka `podpora`):
 *   podpora.navigace
 *     items  popisek = klíč záložky (`podpora`, `obchodni-podminky`, `gdpr`,
 *            `cookies`, `reklamace`, `doprava`, `faq`), hodnota = text v liště
 *
 * Obsah (právní text, otázky) rám nemění — jen ho obklopí. `data-fom-page`
 * vypíná přechodný drátěný model (styles/wireframe.scss).
 */
export default async function HelpShell({
  current,
  page,
  copy,
  children,
}: {
  current: HelpTab
  /** Hodnota `data-fom-page` (podpora, pravni, dotazy). */
  page: string
  /** Bloky stránky `podpora`, když je stránka už načetla. */
  copy?: CopyBlocks
  children: ReactNode
}) {
  const blocks = copy ?? (await getPageCopy(SUPPORT_PAGE))

  return (
    <div className={s.page} data-fom-page={page}>
      <HelpNav current={current} block={blocks["podpora.navigace"] ?? null} />
      {children}
    </div>
  )
}
