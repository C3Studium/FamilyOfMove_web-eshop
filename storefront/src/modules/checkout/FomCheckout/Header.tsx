"use client"

import Image from "next/image"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import { copyText } from "./ui"
import s from "./header.module.scss"

/**
 * Zúžená hlavička pokladny: logo, „Zabezpečená pokladna" a cesta zpátky do
 * košíku. Žádné menu, hledání ani šuplík košíku — z pokladny se neodbíhá.
 * Texty z bloku `pokladna.uvod` (položky `zpet`, `bezpecne`).
 */
export default function CheckoutHeader({ uvod }: { uvod?: CopyBlock }) {
  useEditRerender()
  const zpet = copyText(uvod, "zpet")
  const bezpecne = copyText(uvod, "bezpecne")

  return (
    <header className={s.head}>
      <LocalizedClientLink href="/" className={s.brand} aria-label="Family of Move — domů">
        <Image
          className={s.logo}
          src="/fom/logo/fom-lockup.svg"
          alt="Family of Move"
          width={516}
          height={228}
          priority
          unoptimized
          data-fom-logo
        />
      </LocalizedClientLink>

      <p className={s.secure}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="5" y="10" width="14" height="10" rx="1.5" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
        <span {...bezpecne.attrs}>{bezpecne.text}</span>
      </p>

      <LocalizedClientLink href="/cart" className={s.back} data-testid="checkout-back-to-cart">
        <span aria-hidden="true">←</span> <span {...zpet.attrs}>{zpet.text}</span>
      </LocalizedClientLink>
    </header>
  )
}
