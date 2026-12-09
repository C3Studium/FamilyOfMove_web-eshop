import Link from "next/link"

import { getNotFoundCopy } from "@lib/data/site-copy"
import CmsText from "@modules/common/components/cms-text"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import FomNotFound, { type NotFoundLink } from "./index"

/**
 * Celá stránka „nenalezeno" pro všechny `not-found.tsx` (kořen, web, košík,
 * pokladny). `from="store"` = první cesta vede do obchodu (košík, pokladna),
 * jinak domů. `plain` = holý `next/link` (kořenový not-found mimo [countryCode]).
 */
export default async function NotFoundPage({
  from = "home",
  plain = false,
}: {
  from?: "home" | "store"
  plain?: boolean
}) {
  const copy = await getNotFoundCopy()

  const home = (
    <CmsText doc={copy.doc} field={copy.fields.home}>
      {copy.home}
    </CmsText>
  )
  const store = (
    <CmsText doc={copy.doc} field={copy.fields.store}>
      {copy.store}
    </CmsText>
  )

  const links: NotFoundLink[] =
    from === "store"
      ? [
          { href: "/store", label: <>{store} →</>, primary: true },
          { href: "/", label: home },
          { href: "/podpora", label: "Kontakt" },
        ]
      : [
          { href: "/", label: <>{home} →</>, primary: true },
          { href: "/store", label: "E-shop" },
          { href: "/#aktivity", label: "Aktivity" },
          { href: "/podpora", label: "Kontakt" },
        ]

  return (
    <FomNotFound
      title={
        <CmsText doc={copy.doc} field="title">
          {copy.title}
        </CmsText>
      }
      message={
        <CmsText doc={copy.doc} field="body">
          {copy.message}
        </CmsText>
      }
      links={links}
      renderLink={(link, className) =>
        plain ? (
          <Link href={link.href} className={className}>
            {link.label}
          </Link>
        ) : (
          <LocalizedClientLink href={link.href} className={className}>
            {link.label}
          </LocalizedClientLink>
        )
      }
    />
  )
}
