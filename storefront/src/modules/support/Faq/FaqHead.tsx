"use client"

import { editable } from "@c3studium/valecms/edit"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"

import PageHead from "../HelpShell/PageHead"

/** Hlavička FAQ z bloku `dotazy.hero` (nadpis + ručně psaný řádek). */
export default function FaqHead({ block }: { block: CopyBlock | null }) {
  useEditRerender()
  const ed = (path: string) => (block ? editable(block, path) : {})

  return (
    <PageHead
      tab="faq"
      title={block?.title?.trim() || "Časté otázky"}
      titleEdit={ed("title")}
      marker={[
        block?.accent?.[0]?.trim() || "rychlé odpovědi,",
        block?.accent?.[1]?.trim() || "žádné kecy",
      ]}
      markerEdit={ed("accent")}
    />
  )
}
