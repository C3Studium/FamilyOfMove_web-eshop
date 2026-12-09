"use client"

import Link from "next/link"
import { useParams } from "next/navigation"
import type { ReactNode } from "react"

/**
 * Odkaz z obsahu stránky: cesta bez kódu země (`/dotazy`), kotva úvodní
 * stránky (`#tym` → `/cz#tym`, jako v chromu), nebo cizí adresa.
 */
export default function SmartLink({
  href,
  children,
  ...rest
}: {
  href: string
  children: ReactNode
  className?: string
  [attr: string]: unknown
}) {
  const { countryCode } = useParams<{ countryCode: string }>()

  if (href.startsWith("#") || (href.startsWith("/") && !href.startsWith("//"))) {
    return (
      <Link href={`/${countryCode}${href}`} {...rest}>
        {children}
      </Link>
    )
  }
  const external = /^https?:\/\//i.test(href)
  return (
    <a href={href} {...rest} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
      {children}
    </a>
  )
}
