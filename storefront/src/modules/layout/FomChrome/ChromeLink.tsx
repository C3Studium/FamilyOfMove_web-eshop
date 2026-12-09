"use client"

import Link from "next/link"
import type { ReactNode } from "react"

import { useChrome } from "./context"

/**
 * Odkaz chromu. `to` je cesta bez kódu země (`/store`) nebo kotva úvodní
 * stránky (`#aktivity`) — ta vede na `/cz#aktivity` odkudkoli. Klik zavře
 * otevřené okno (a s ním zámek stránky) dřív, než se přejde.
 */
export default function ChromeLink({
  to,
  children,
  className,
  ...rest
}: {
  to: string
  children: ReactNode
  className?: string
  [attr: string]: unknown
}) {
  const { href, follow } = useChrome()
  return (
    <Link href={href(to)} className={className} onClick={(event) => follow(event, to)} {...rest}>
      {children}
    </Link>
  )
}
