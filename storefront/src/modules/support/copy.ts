import type { CopyBlock, CopyPage } from "@lib/util/site-copy"

/**
 * Klíč stránky Podpora ve Studiu. `CopyPage` (`@lib/util/site-copy`) ho zatím
 * nezná — stránka vznikla s portem FoM a registrace bloků ve
 * `valecms.config.ts` je na integraci. Do té doby čtení vrátí prázdno a
 * všechno jede z výchozích textů v kódu.
 */
export const SUPPORT_PAGE = "podpora" as unknown as Exclude<CopyPage, "global">

/** Text položky bloku podle popisku, nebo výchozí z kódu. */
export const itemOr = (block: CopyBlock | null | undefined, label: string, fallback: string) =>
  block?.items?.find((item) => item.label === label)?.value?.trim() || fallback

/** Text pole bloku (`title`, `headline`), nebo výchozí z kódu. */
export const fieldOr = (
  block: CopyBlock | null | undefined,
  field: "title" | "headline",
  fallback: string
) => block?.[field]?.trim() || fallback
