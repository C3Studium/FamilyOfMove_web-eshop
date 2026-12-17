"use client"

import { editable } from "@c3studium/valecms/edit"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { shippingClassOfProduct } from "@lib/util/shipping-kinds"
import type { CopyBlock } from "@lib/util/site-copy"
import type { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { MADE_TO_ORDER_NO_RETURN } from "@modules/products/components/made-to-order-notice"
import SafetyNotice from "@modules/products/components/safety-notice"
import { useId, type ReactNode } from "react"

import type { SizeChart } from "./BuyBox"
import { copyOf } from "./copy"
import s from "./style.module.scss"

/* Výchozí ceník dopravy z prototypu (demo — potvrdit s FoM ve Studiu). */
const DEFAULT_SHIPPING: [string, string][] = [
  ["Osobně na tréninku", "zdarma"],
  ["Zásilkovna · výdejní místo", "79 Kč"],
  ["Kurýr na adresu", "119 Kč"],
]

const metaText = (meta: Record<string, unknown>, key: string) =>
  typeof meta[key] === "string" ? (meta[key] as string).trim() : ""

/** Body „Detailů" z dat výrobku (Medusa) — nic se nevymýšlí. */
export const detailLines = (product: HttpTypes.StoreProduct): string[] => {
  const meta = (product.metadata ?? {}) as Record<string, unknown>
  const own = Array.isArray(meta.details)
    ? (meta.details as unknown[]).filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
    : metaText(meta, "details")
        .split(/\n+/)
        .map((line) => line.trim())
        .filter(Boolean)
  const dimensions =
    metaText(meta, "dimensions") ||
    [
      product.height ? `výška ${product.height} cm` : "",
      product.width ? `šířka ${product.width} cm` : "",
      product.length ? `hloubka ${product.length} cm` : "",
    ]
      .filter(Boolean)
      .join(", ")
  const parcel = {
    male: "Malá zásilka",
    velke: "Velká zásilka",
    poukaz: "Poukaz — posíláme dopisem",
  }[shippingClassOfProduct(meta)]
  return [
    ...own,
    product.material?.trim() ? `Materiál: ${product.material.trim()}` : "",
    dimensions ? `Rozměry: ${dimensions}` : "",
    product.weight ? `Hmotnost: ${product.weight} g` : "",
    meta.shipping_class ? `Velikost zásilky: ${parcel}` : "",
  ].filter(Boolean)
}

const ICONS = {
  detail: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5z" />
      <path d="M4 7.5 12 12l8-4.5M12 12v9" />
    </svg>
  ),
  velikosti: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2.5 8.5h19v7h-19z" />
      <path d="M6 8.5v3M9.5 8.5v2M13 8.5v3M16.5 8.5v2M20 8.5v3" />
    </svg>
  ),
  doprava: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2.5 6.5h11v9h-11zM13.5 9.5h4l3 3v3h-7z" />
      <circle cx="6.5" cy="17" r="1.8" />
      <circle cx="17" cy="17" r="1.8" />
    </svg>
  ),
  vraceni: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 12a8 8 0 1 0 2.3-5.7" />
      <path d="M4 3.5v4h4" />
    </svg>
  ),
}

/**
 * Tři krátké řádky pod popisem (prototyp `.faq`): Detaily, Doprava
 * a doručení, Vrácení a výměna. Otevřený je vždy jen jeden.
 *
 * Vrácení je poučení o zákonném právu (§ 1829 OZ) a výjimka pro zakázku
 * (§ 1837 OZ) — znění z dosavadní stránky výrobku, ne z prototypu
 * (ten sliboval 30 dní a výměnu, což obchodní podmínky neříkají).
 */
export default function Faq({
  product,
  categoryHandles,
  fullDescription,
  madeToOrder,
  open,
  onOpen,
  block,
  shippingBlock,
  sizes,
  currentSize,
  sizeBlock,
}: {
  product: HttpTypes.StoreProduct
  categoryHandles: string[]
  /** Celý popis, když se nahoře zkrátil. */
  fullDescription: string | null
  madeToOrder: boolean
  open: number
  onOpen: (index: number) => void
  block?: CopyBlock
  shippingBlock?: CopyBlock
  /** Tabulka velikostí — vlastní sekce (klient 17. 12. 2026), jen u výrobku s velikostmi. */
  sizes?: SizeChart | null
  /** Vybraná velikost — její řádek svítí. */
  currentSize?: string
  sizeBlock?: CopyBlock
}) {
  useEditRerender()
  const id = useId()
  const { t, ed } = copyOf(block)
  const lines = detailLines(product)
  const shipping = copyOf(shippingBlock)
  const rows: { label: string; value: string; edit: Record<string, string | undefined> }[] =
    shippingBlock?.items?.some((item) => item.label?.trim())
      ? shippingBlock.items
          .filter((item) => item.label?.trim())
          .map((item) => ({ label: item.label, value: item.value, edit: shipping.ed(item.label) }))
      : DEFAULT_SHIPPING.map(([label, value]) => ({ label, value, edit: {} }))

  const items: { key: keyof typeof ICONS; title: ReactNode; body: ReactNode }[] = [
    {
      key: "detail",
      title: <span {...ed("detaily")}>{t("detaily", "Detaily")}</span>,
      body: (
        <>
          {fullDescription && <p>{fullDescription}</p>}
          {lines.length > 0 && (
            <ul>
              {lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          <div className={s.safety}>
            <SafetyNotice
              categoryHandles={categoryHandles}
              description={product.description}
              metadata={product.metadata as Record<string, unknown> | null}
              variants={product.variants}
            />
          </div>
        </>
      ),
    },
    ...(sizes && sizes.rows.length
      ? [
          {
            key: "velikosti" as const,
            title: <span {...ed("velikosti")}>{t("velikosti", "Tabulka velikostí")}</span>,
            body: (
              <table className={s.sizes}>
                <thead>
                  <tr>
                    <th scope="col">Vel.</th>
                    {sizes.head.map((head) => (
                      <th scope="col" key={head}>
                        {head}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sizes.rows.map((row) => (
                    <tr
                      key={row.size}
                      data-on={currentSize === row.size || undefined}
                      {...(row.path ? editable(sizeBlock, row.path) : {})}
                    >
                      <th scope="row">{row.size}</th>
                      {row.values.map((value, i) => (
                        <td key={i}>
                          {value}
                          {/\d$/.test(value) && <small> cm</small>}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            ),
          },
        ]
      : []),
    {
      key: "doprava",
      title: <span {...ed("doprava")}>{t("doprava", "Doprava a doručení")}</span>,
      body: (
        <>
          <dl>
            {rows.map((row) => (
              <div key={row.label}>
                <dt>{row.label}</dt>
                <dd {...row.edit}>{row.value}</dd>
              </div>
            ))}
          </dl>
          <p {...ed("doprava.text")}>
            {t("doprava.text", "Skladem odesíláme do 2 pracovních dnů, doručení obvykle do 1–3 dnů.")}
          </p>
          <p>
            <LocalizedClientLink href="/doprava-a-platba">
              <span {...ed("doprava.odkaz")}>{t("doprava.odkaz", "Doprava a platba →")}</span>
            </LocalizedClientLink>
          </p>
        </>
      ),
    },
    {
      key: "vraceni",
      title: <span {...ed("vraceni")}>{t("vraceni", "Vrácení a výměna")}</span>,
      body: (
        <>
          <p>
            {madeToOrder
              ? MADE_TO_ORDER_NO_RETURN
              :"Do 14 dnů od převzetí můžete zboží vrátit bez udání důvodu. Neplatí to pro zboží vyrobené na zakázku."}
          </p>
          <p>
            <LocalizedClientLink href="/odstoupeni-od-smlouvy">
              <span {...ed("vraceni.odkaz")}>{t("vraceni.odkaz", "Jak vrátit zboží →")}</span>
            </LocalizedClientLink>
          </p>
          <p>
            <LocalizedClientLink href="/reklamacni-rad">Reklamační řád →</LocalizedClientLink>
          </p>
        </>
      ),
    },
  ]

  return (
    <div className={s.faq}>
      {items.map((item, i) => {
        const isOpen = open === i
        const panel = `${id}-qa${i}`
        return (
          <div key={item.key} className={s.qa} data-open={isOpen || undefined}>
            <button
              type="button"
              aria-expanded={isOpen}
              aria-controls={panel}
              onClick={() => onOpen(isOpen ? -1 : i)}
            >
              {ICONS[item.key]}
              <span className={s.qaTitle}>{item.title}</span>
              <i aria-hidden="true" />
            </button>
            <div className={s.ans} id={panel} role="region" aria-hidden={!isOpen}>
              <div inert={!isOpen}>{item.body}</div>
            </div>
          </div>
        )
      })}
    </div>
  )
}
