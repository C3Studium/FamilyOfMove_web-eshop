"use client"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { productAvailability, availabilityLabel } from "@lib/util/availability"
import { isPriceOnRequest } from "@lib/util/price-on-request"
import type { CopyBlock } from "@lib/util/site-copy"
import type { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import Image from "next/image"
import { useId, type CSSProperties } from "react"

import { copyOf } from "./copy"
import FomMark from "./Mark"
import { looksCutOut, money } from "./shared"
import { tornNote, tornRect } from "./torn"
import s from "./extras.module.scss"

type Tone = "acid" | "paper" | "dark" | "stone" | "ball" | "sand"

/* Podklady karet jako v katalogu (prototyp 04-eshop); `metadata.pozadi` smí určit ručně. */
const TONES: Tone[] = ["acid", "paper", "dark", "stone", "ball", "sand"]
const TONE_ALIASES: Record<string, Tone> = {
  acid: "acid", zluta: "acid", paper: "paper", papir: "paper", bila: "paper", dark: "dark", tmava: "dark",
  cerna: "dark", stone: "stone", seda: "stone", ball: "ball", oranzova: "ball", sand: "sand", bezova: "sand",
}

const toneOf = (product: HttpTypes.StoreProduct, i: number): Tone => {
  const own = (product.metadata as Record<string, unknown> | null)?.pozadi
  return (typeof own === "string" && TONE_ALIASES[own.toLowerCase()]) || TONES[i % TONES.length]
}

/** „549,-" / „od 549,-" / „Cena po domluvě" — bez slevy (u slevy by musela stát cena za 30 dní). */
const priceOf = (product: HttpTypes.StoreProduct): string | null => {
  if (isPriceOnRequest(product.metadata as Record<string, unknown> | null)) return "Cena po domluvě"
  const priced = (product.variants ?? []).filter((v) => v.calculated_price?.calculated_amount != null)
  if (!priced.length) return null
  const amounts = priced.map((v) => Number(v.calculated_price!.calculated_amount))
  const min = Math.min(...amounts)
  const currency = String(priced[0].calculated_price?.currency_code ?? "czk")
  return `${amounts.some((a) => a !== min) ? "od " : ""}${money(min, currency)}`
}

/**
 * „Mohlo by se hodit" — pár kusů ze stejné kategorie (bez právě otevřeného)
 * a na konci lísteček z prototypu (`.parkend`). Malá vlastní karta, ne karta
 * katalogu: stránka výrobku nesmí záviset na rozpracovaném e-shopu.
 */
export default function Related({
  products,
  block,
}: {
  products: HttpTypes.StoreProduct[]
  /** Blok `produkt.souvisejici`. */
  block?: CopyBlock
}) {
  useEditRerender()
  const { t, ed } = copyOf(block)
  const id = useId()

  return (
    <>
      {products.length > 0 && (
        <section className={s.related} aria-labelledby={`${id}-h`}>
          <header className={s.head}>
            <small {...ed("stitek")}>{t("stitek", "Ještě")}</small>
            <h2 id={`${id}-h`} {...ed("nadpis")}>
              {t("nadpis", "Mohlo by se hodit")}
            </h2>
          </header>
          <ul className={s.relList}>
            {products.map((product, i) => {
              const image = product.thumbnail || product.images?.[0]?.url || null
              const cut = image ? looksCutOut(image) : false
              const price = priceOf(product)
              const sold = productAvailability(product) === "sold-out"
              return (
                <li key={product.id}>
                  <LocalizedClientLink href={`/products/${product.handle}`} className={s.card}>
                    <span
                      className={s.cardSheet}
                      data-tone={toneOf(product, i)}
                      style={{ "--tear": tornRect(900 + i * 7, 3) } as CSSProperties}
                    >
                      {image ? (
                        <Image
                          src={image}
                          alt=""
                          fill
                          sizes="(min-width: 1024px) 22vw, 46vw"
                          className={cut ? s.cardCut : s.cardPhoto}
                        />
                      ) : (
                        <FomMark className={s.cardMark} />
                      )}
                      <i className={s.cardNum} aria-hidden="true">
                        {String(i + 1).padStart(2, "0")}
                      </i>
                    </span>
                    <span className={s.cardBody}>
                      <b>{product.title}</b>
                      <span>
                        {price ?? "Na dotaz"}
                        {sold && <em>{` · ${availabilityLabel["sold-out"]}`}</em>}
                      </span>
                    </span>
                  </LocalizedClientLink>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      <div className={s.parkend} aria-hidden="true">
        <p className={s.endNote} style={{ "--nc": tornNote(510) } as CSSProperties}>
          <small {...ed("ulice.stitek")}>{t("ulice.stitek", "Ulice")}</small>
          <span {...ed("ulice.text")}>{t("ulice.text", "Tady ji nosíme.")}</span>
        </p>
      </div>
    </>
  )
}
