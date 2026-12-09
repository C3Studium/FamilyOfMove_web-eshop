"use client"

import Link from "next/link"
import React from "react"

import { shopHref } from "@lib/util/shop-path"

/**
 * Odkaz uvnitř obchodu. Adresy jsou bez kódu země (`/store`, ne `/cz/store`) —
 * middleware je vnitřně přepíše na `app/[countryCode]` (viz `lib/util/shop-path.ts`).
 * Komponenta zůstává jako jediné místo, kde by se kód země případně vrátil.
 */
const LocalizedClientLink = ({
  children,
  href,
  ...props
}: {
  children?: React.ReactNode
  href: string
  className?: string
  /* The handler is forwarded to a real `<a>`, so it is handed a real event. Typed as
     `() => void` this rejected every caller that wanted to read one — e.g. to call
     preventDefault. Optional parameters keep the zero-argument callers valid. */
  onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void
  passHref?: true
  [x: string]: any
}) => {
  return (
    <Link href={shopHref(href)} {...props}>
      {children}
    </Link>
  )
}

export default LocalizedClientLink
