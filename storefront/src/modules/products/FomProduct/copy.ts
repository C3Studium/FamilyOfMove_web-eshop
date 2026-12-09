"use client"

import { editable } from "@c3studium/valecms/edit"
import { itemFieldPath, itemText, type CopyBlock } from "@lib/util/site-copy"

/**
 * Čtení textů bloku: `t(popisek, výchozí)` vrátí text ze Studia nebo výchozí
 * znění z prototypu, `ed(popisek)` anotaci pro úpravy v místě (jen když
 * položka v bloku existuje). Volající komponenta volá `useEditRerender()`.
 */
export const copyOf = (block: CopyBlock | undefined) => ({
  t: (label: string, fallback: string) => itemText(block, label, fallback),
  ed: (label: string): Record<string, string | undefined> => {
    const path = itemFieldPath(block, label)
    return path ? editable(block, path) : {}
  },
})

/** Seznam z položek bloku (hodnoty v pořadí), nebo výchozí seznam. */
export const listOf = (block: CopyBlock | undefined, fallback: string[]): string[] => {
  const values = (block?.items ?? []).map((item) => item.value?.trim()).filter(Boolean) as string[]
  return values.length ? values : fallback
}
