/**
 * Časté otázky (`/dotazy`) — prototyp 08, pohled #faq, v rámu nápovědy
 * (rám je v layoutu skupiny `(pomoc)`).
 *
 * Data jako dřív (viz `./data.ts`): otázky ze Studia (`getFaq()`), záložně
 * seznam v kódu s přepisy z bloku `dotazy.otazky`.
 *
 * Bloky (stránka `dotazy`):
 *   dotazy.hero      title = nadpis („Časté otázky"); accent[0] + accent[1] =
 *                    ručně psaný řádek a zvýrazněný konec („rychlé odpovědi," /
 *                    „žádné kecy")
 *   dotazy.otazky    questions[] = přepis výchozích otázek (pozicí);
 *                    headline = věta na lístku pod seznamem („Odpověď tu není?"),
 *                    accent[3] = odkaz na lístku („Napiš nám")
 *   dotazy.seo       titulek a popis (route)
 * a z Podpory `podpora.navigace` (lišta) a `podpora.formular` (formulář dotazu).
 *
 * `?produkt=<handle>` (cena na dotaz, `inquiryHref`) otevře nad otázkami
 * rámeček „Dotaz k výrobku" s formulářem podpory, předmět = název výrobku.
 * `#<kotva otázky>` otázku rozbalí; staré kotvy `#faq-kurzy` apod. vyberou
 * kategorii stejného jména.
 */

import type { CopyBlocks, FaqCategory, FaqQuestion } from "@lib/util/site-copy"

import ContactForm from "../ContactForm"
import { prefillFrom } from "../ContactForm/prefill"
import FaqHead from "./FaqHead"
import FaqClient from "./FaqClient"
import { resolveFaq } from "./data"
import s from "./style.module.scss"

export default function FaqPage({
  copy,
  support,
  faq,
  produkt,
}: {
  /** Bloky stránky `dotazy`. */
  copy: CopyBlocks
  /** Bloky stránky `podpora` (lišta, formulář). */
  support: CopyBlocks
  faq: { questions: FaqQuestion[]; categories: FaqCategory[] }
  /** `?produkt=` — handle a název výrobku (název bez backendu chybí). */
  produkt?: { handle: string; title: string | null } | null
}) {
  const texts = copy["dotazy.otazky"] ?? null
  const { chips, list } = resolveFaq(faq, texts)
  const prefill = produkt ? prefillFrom({ produkt: produkt.handle }, produkt.title) : null

  return (
    // Rám s lištou záložek je v layoutu skupiny `(pomoc)` (`HelpShell`).
    <>
      <FaqHead block={copy["dotazy.hero"] ?? null} />

      {prefill ? (
        <section className={s.inquiry} aria-labelledby="dotaz-k-vyrobku" id="dotaz">
          <div className={s.inquiryHead}>
            <h2 id="dotaz-k-vyrobku">Dotaz k výrobku</h2>
            <p>
              <b>{produkt?.title || produkt?.handle}</b> — napiš, co potřebuješ vědět, a ozveme se
              s cenou a termínem.
            </p>
          </div>
          <ContactForm block={support["podpora.formular"] ?? null} prefill={prefill} idPrefix="dotaz" />
        </section>
      ) : null}

      <FaqClient chips={chips} list={list} texts={texts} />
    </>
  )
}
