"use client"

import { motion } from "framer-motion"
import Image from "next/image"

import LocalizedClientLink from "@modules/common/components/localized-client-link"
import PremiumActionLink from "@modules/common/components/premium-action-link"
import DeleteButton from "../components/delete-button/DeleteButton"
import ShareButton from "../components/share-button/ShareButton"
import {
  AccountPageReveal,
  AccountSectionReveal,
} from "../components/account-page-reveal"
import { accountListItemVariants, accountListVariants } from "../motion"
import s from "./styles/wishlist-template.module.scss"
import AccountInteractiveSurface from "../components/account-interactive-surface"
import { useTexty } from "@lib/context/texty"

function getVariantOptionsSummary(variant: any): string {
  if (!variant) return ""
  const values = Array.isArray(variant.options)
    ? variant.options.map((option: any) => option?.value).filter(Boolean)
    : []
  return values.length ? values.join(" / ") : variant.title || ""
}

type WishlistTemplateProps = {
  items: any[]
  countryCode: string
  isPreview?: boolean
}

export default function WishlistTemplate({
  items,
  isPreview = false,
}: WishlistTemplateProps) {
  /* Věty z administrace (Právní věci a texty → Texty obchodu). */
  const texty = useTexty()
  return (
    <AccountPageReveal
      className={s.accountWishlistRoot}
      data-testid="wishlist-page-wrapper"
    >
      <AccountSectionReveal className={s.accountWishlistHeader}>
        <p>Váš účet · oblíbené</p>
        <div className={s.accountWishlistHeading}>
          <h1>
            Oblíbené
            <em>kousky.</em>
          </h1>
          <span>{String(items.length).padStart(2, "0")} uložených</span>
        </div>
        <div className={s.accountWishlistIntro}>
          <p>
            {texty["account.templates_24"]}</p>
          {items.length > 0 && !isPreview && (
            <ShareButton data-testid="share-button" />
          )}
        </div>
      </AccountSectionReveal>

      <AccountSectionReveal className={s.accountWishlistBody}>
        {isPreview && (
          <div className={s.accountPreviewNotice}>
            <span>Vývojový náhled</span>
            <p>
              {texty["account.templates_25"]}</p>
          </div>
        )}

        {items.length === 0 ? (
          <div className={s.accountWishlistEmpty}>
            <div>
              <span>Zatím je tu prázdno</span>
              <p>{texty["account.templates_26"]}</p>
            </div>
            <PremiumActionLink
              href="/store"
              text="Prohlédnout výrobky"
              className={s.accountWishlistAction}
            />
          </div>
        ) : (
          <motion.ul
            className={s.accountWishlistGrid}
            variants={accountListVariants}
            initial="hidden"
            animate="visible"
          >
            {items.map((item: any, index: number) => {
              const variant = item?.product_variant
              const product = variant?.product
              const title =
                product?.title || variant?.title || "Z provozovny"
              const subtitle = getVariantOptionsSummary(variant)
              const href = product?.handle
                ? `/products/${product.handle}`
                : "/store"
              const image =
                product?.thumbnail || "/assets/placeholder.svg"

              return (
                <motion.li
                  key={item.id}
                  className={s.accountWishlistCard}
                  variants={accountListItemVariants}
                >
                  <AccountInteractiveSurface
                    className={s.accountWishlistSurface}
                    contentClassName={s.accountWishlistSurfaceContent}
                  >
                    <LocalizedClientLink
                      className={s.accountWishlistProduct}
                      href={href}
                    >
                      <div className={s.accountWishlistImage}>
                        <Image
                          src={image}
                          alt={title}
                          width={520}
                          height={640}
                          quality={90}
                        />
                        <span>{String(index + 1).padStart(2, "0")}</span>
                        {isPreview && <i>Náhled</i>}
                      </div>
                    </LocalizedClientLink>
                    <div className={s.accountWishlistCardFooter}>
                      <LocalizedClientLink
                        className={s.accountWishlistInfo}
                        href={href}
                      >
                        <span>Z provozovny</span>
                        <h2>{title}</h2>
                        {subtitle && <p>{subtitle}</p>}
                      </LocalizedClientLink>
                      {!isPreview && (
                        <div className={s.accountWishlistCardAction}>
                          <DeleteButton itemId={item.id} />
                        </div>
                      )}
                    </div>
                  </AccountInteractiveSurface>
                </motion.li>
              )
            })}
          </motion.ul>
        )}
      </AccountSectionReveal>
    </AccountPageReveal>
  )
}
