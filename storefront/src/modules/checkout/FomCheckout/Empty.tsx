"use client"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import Sketch from "@modules/common/Sketch"

import s from "./empty.module.scss"
import { Arrow, copyText } from "./ui"

/** Pokladna bez zboží: skica prázdného košíku a cesta zpátky do obchodu. */
export default function EmptyCheckout({ block }: { block?: CopyBlock }) {
  useEditRerender()
  const title = copyText(block, "prazdno.nadpis")
  const text = copyText(block, "prazdno.text")
  const back = copyText(block, "prazdno.zpet")

  return (
    <div className={s.empty} data-testid="checkout-empty">
      <Sketch name="kosik" className={s.sketch} />
      <h1 {...title.attrs}>{title.text}</h1>
      <p {...text.attrs}>{text.text}</p>
      <LocalizedClientLink href="/store" className={s.back}>
        <span {...back.attrs}>{back.text}</span>
        <Arrow />
      </LocalizedClientLink>
    </div>
  )
}
