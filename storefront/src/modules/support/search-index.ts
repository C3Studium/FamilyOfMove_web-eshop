import "server-only"

import { getLegalFacts } from "@lib/data/legal-facts"
import { getLegalRegistry } from "@lib/data/legal-registry"
import { inlineToPlain } from "@lib/legal/inline"
import { LEGAL_PATHS } from "@lib/legal/registry"
import type { LegalBlock, LegalSlug } from "@lib/legal/types"

import { plainAnswer, type FaqEntry } from "./Faq/data"

/**
 * Rejstřík pro hledání na Podpoře (prototyp 08, `INDEX`): otázky z FAQ,
 * kapitoly platných právních dokumentů a dva formuláře. Text kapitoly se
 * zkracuje — prohlížeč dostane jen tolik, kolik hledání potřebuje, ne celé
 * dokumenty.
 */

export type SearchEntry = {
  /** Kde to je („Časté otázky", „Obchodní podmínky"). */
  kicker: string
  title: string
  text: string
  href: string
}

const DOCS: LegalSlug[] = [
  "obchodni-podminky",
  "reklamacni-rad",
  "doprava-a-platba",
  "ochrana-osobnich-udaju",
  "cookies",
]

const TEXT_LIMIT = 420

const blockText = (block: LegalBlock, plain: (text: string) => string): string => {
  switch (block.type) {
    case "p":
      return plain(block.text)
    case "ul":
    case "ol":
      return block.items.map(plain).join(" ")
    case "table":
      return [block.caption ?? "", ...block.head, ...block.rows.flat()].map(plain).join(" ")
    case "box":
      return [block.title ?? "", ...block.blocks.map((inner) => blockText(inner, plain))].join(" ")
    case "form":
      return [block.title ?? "", ...block.fields.map((field) => field.label)].map(plain).join(" ")
  }
}

export async function buildSearchIndex(faq: FaqEntry[]): Promise<SearchEntry[]> {
  const entries: SearchEntry[] = faq.map((entry) => ({
    kicker: entry.category || "Časté otázky",
    title: entry.question,
    text: plainAnswer(entry.answer).slice(0, TEXT_LIMIT),
    href: `/dotazy#${entry.id}`,
  }))

  try {
    const [registry, liveFacts] = await Promise.all([getLegalRegistry(), getLegalFacts()])
    for (const slug of DOCS) {
      const doc = registry.currentVersion(slug)
      if (!doc) continue
      const facts = registry.factsFor(doc.slug, doc.version, liveFacts)
      const plain = (text: string) =>
        inlineToPlain(text, { facts, hrefFor: (path) => path }).replace(/\s*\([^)]*\/[^)]*\)/g, "")
      for (const section of doc.sections) {
        entries.push({
          kicker: doc.title,
          title: section.title,
          text: section.blocks
            .map((block) => blockText(block, plain))
            .join(" ")
            .replace(/\s+/g, " ")
            .slice(0, TEXT_LIMIT),
          href: `${LEGAL_PATHS[slug]}#${section.id}`,
        })
      }
    }
  } catch (error) {
    console.error("[podpora] Rejstřík právních dokumentů se nepodařilo sestavit.", error)
  }

  entries.push(
    {
      kicker: "Reklamace a vrácení",
      title: "Formulář pro odstoupení od smlouvy",
      text: "vrácení 14 dní odstoupit vrátit zboží",
      href: LEGAL_PATHS["odstoupeni-od-smlouvy"],
    },
    {
      kicker: "Reklamace a vrácení",
      title: "Reklamační protokol",
      text: "reklamace vada záruka reklamační formulář",
      href: LEGAL_PATHS["reklamacni-protokol"],
    }
  )

  return entries
}
