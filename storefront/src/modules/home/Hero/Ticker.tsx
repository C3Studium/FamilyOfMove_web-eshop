"use client"

/**
 * Běžící pás pod hero. Dvě stejné poloviny (každá 3× všechna slova),
 * posun o −50 % = bezešvá smyčka. Dekorace — `aria-hidden`.
 */

import { editable } from "@c3studium/valecms/edit"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import { Fragment } from "react"

import { TICKER_WORDS } from "./data"
import s from "./style.module.scss"

export default function Ticker({ block }: { block: CopyBlock | null }) {
  useEditRerender()

  const fromCms = (block?.items ?? [])
    .map((item, index) => ({ text: (item.value || item.label || "").trim(), index, field: item.value?.trim() ? "value" : "label" }))
    .filter((w) => w.text)
  const words = fromCms.length
    ? fromCms
    : TICKER_WORDS.map((text) => ({ text, index: -1, field: "value" }))

  return (
    <div className={s.ticker} aria-hidden="true">
      <div className={s.tickerTrack}>
        {[0, 1].map((half) => (
          <span key={half}>
            {[0, 1, 2].map((rep) =>
              words.map((w, i) => (
                <Fragment key={`${rep}-${i}`}>
                  <span
                    {...(half === 0 && rep === 0 && w.index >= 0 && block
                      ? editable(block, `items.${w.index}.${w.field}`)
                      : {})}
                  >
                    {w.text}
                  </span>{" "}
                  <b>●</b>{" "}
                </Fragment>
              ))
            )}
          </span>
        ))}
      </div>
    </div>
  )
}
