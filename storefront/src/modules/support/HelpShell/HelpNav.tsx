"use client"

import { editable } from "@c3studium/valecms/edit"
import useEditRerender from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { itemFieldPath } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useEffect, useRef } from "react"

import { itemOr } from "../copy"
import { HELP_TABS, type HelpTab } from "../tabs"
import s from "./style.module.scss"

/**
 * Lišta záložek nápovědy. Na telefonu a tabletu na výšku se posouvá do
 * strany; aktuální záložka se při příchodu natočí do zorného pole (posunem
 * lišty, ne stránky).
 */
export default function HelpNav({ current, block }: { current: HelpTab; block: CopyBlock | null }) {
  useEditRerender()
  const listRef = useRef<HTMLOListElement>(null)

  useEffect(() => {
    const list = listRef.current
    const active = list?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!list || !active || list.scrollWidth <= list.clientWidth) return
    list.scrollLeft = active.offsetLeft - (list.clientWidth - active.offsetWidth) / 2
  }, [current])

  return (
    <nav className={s.nav} aria-label="Podpora a pravidla">
      <ol className={s.tabs} ref={listRef}>
        {HELP_TABS.map((tab, index) => {
          const path = itemFieldPath(block ?? undefined, tab.key)
          return (
            <li key={tab.key}>
              <LocalizedClientLink
                href={tab.href}
                className={s.tab}
                aria-current={tab.key === current ? "page" : undefined}
              >
                <b aria-hidden="true">{String(index + 1).padStart(2, "0")}</b>
                <span {...(block && path ? editable(block, path) : {})}>
                  {itemOr(block, tab.key, tab.label)}
                </span>
              </LocalizedClientLink>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
