import { editable } from "@c3studium/valecms/edit"

import type { CopyBlock } from "@lib/util/site-copy"
import { itemFieldPath, itemText } from "@lib/util/site-copy"

/**
 * `editable()` jen tam, kde cesta v bloku existuje (prázdné CMS = nic).
 * Volat jen z klientských komponent, které volají `useEditRerender()`.
 */
export const ed = (doc: CopyBlock | object | undefined, path: string | undefined) =>
  doc && path ? (editable(doc, path) as Record<string, string>) : {}

/** Text položky bloku + její anotace pro editor. */
export const item = (block: CopyBlock | undefined, label: string, fallback: string) => ({
  text: itemText(block, label, fallback),
  attrs: ed(block, itemFieldPath(block, label)),
})

/** Titulek bloku + anotace. */
export const title = (block: CopyBlock | undefined, fallback: string) => ({
  text: block?.title?.trim() || fallback,
  attrs: ed(block, "title"),
})
