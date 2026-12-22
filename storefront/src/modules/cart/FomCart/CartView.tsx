"use client"

import { TextSlot } from "@c3studium/valecms/texts"
import Image from "next/image"
import { useState, type CSSProperties } from "react"
import type { HttpTypes } from "@medusajs/types"

import { editable } from "@c3studium/valecms/edit"
import { addToCart } from "@lib/data/cart"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { giftVoucherLinesOf, voucherLineNeedsSetup } from "@lib/util/gift-voucher-setup"
import type { ProductionLeadTime } from "@lib/util/commission"
import { convertToLocale } from "@lib/util/money"
import { isPackagingLine, productLines, withPackagingUnderProducts } from "@lib/util/packaging"
import { itemText } from "@lib/util/site-copy"
import type { ShippingFrom } from "@modules/cart/shipping-from"
import { editableItem } from "@modules/common/components/cms-text"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { packagingFor } from "@modules/common/components/packaging-line"
import { ProductIcon } from "@modules/store/FomStore/ProductCard/icons"

import { ACCOUNT, EMPTY, FREE, HEAD, kus, LINES, PROMO, UPSELL } from "./copy"
import type { Availability } from "@lib/util/availability"
import FomLine from "./Line"
import Promo from "./Promo"
import Summary, { Arrow } from "./Summary"
import type { CartBlocks, CartNotes, FreeShipping, UpsellProduct } from "./types"
import s from "./style.module.scss"

type Cart = HttpTypes.StoreCart

export default function CartView({
  cart,
  signedIn,
  blocks,
  notes,
  shippingFrom,
  freeShipping,
  madeToOrderTerms,
  upsell,
  stock,
  seller,
  countryCode,
}: {
  cart: Cart | null
  signedIn: boolean
  blocks: CartBlocks
  notes: CartNotes
  shippingFrom: ShippingFrom | null
  freeShipping: FreeShipping | null
  madeToOrderTerms: ProductionLeadTime[]
  upsell: UpsellProduct[]
  /** Dostupnost podle varianty (`stockOf`). */
  stock: Record<string, Availability>
  seller: string
  countryCode: string
}) {
  /* Košík se po zapnutí editace sám nepřekreslí — viz hook. */
  useEditRerender()

  const items = cart?.items ?? []
  const currency = cart?.currency_code ?? "czk"
  const money = (amount: number) => convertToLocale({ amount, currency_code: currency })
  const count = productLines(items).reduce((sum, item) => sum + item.quantity, 0)
  const head = blocks.head
  const title = head?.title?.trim() || "Košík"
  const lt = (label: keyof typeof LINES) => itemText(blocks.lines, label, LINES[label])

  const upsellSection = upsell.length ? (
    <Upsell products={upsell} block={blocks.upsell} countryCode={countryCode} />
  ) : null

  /* ── prázdný košík ── */
  if (!cart || !items.length) {
    const e = blocks.empty
    const et = (label: keyof typeof EMPTY) => itemText(e, label, EMPTY[label])
    return (
      <div className={`${s.grid} ${s.gridEmpty}`} data-testid="empty-cart-message">
        <div className={s.col}>
          <div className={s.ttl}>
            <h1 {...editable(head, "title")}>{title}</h1>
            <p className={s.cnt}>
              <b {...editableItem(head, "pocet.prazdny")}>
                {itemText(head, "pocet.prazdny", HEAD["pocet.prazdny"])}
              </b>
            </p>
          </div>
          <div className={s.empty}>
            <div className={s.note}>
              <small {...editableItem(e, "stitek")}>{et("stitek")}</small>
              <span {...editableItem(e, "text")}>{et("text")}</span>
            </div>
            <div className={s.row3}>
              <LocalizedClientLink href="/store" className={s.cta}>
                <span {...editableItem(e, "tlacitko")}>{et("tlacitko")}</span>
                <Arrow />
              </LocalizedClientLink>
            </div>
          </div>
          {upsellSection}
        </div>
      </div>
    )
  }

  /* Balné patří pod svůj výrobek; osiřelé balné jako vlastní tenký řádek. */
  const ordered = withPackagingUnderProducts(
    [...items].sort((a, b) => ((a.created_at ?? "") > (b.created_at ?? "") ? -1 : 1))
  )
  const voucherLines = giftVoucherLinesOf(cart as never)
  const anchorLineId =
    (voucherLines.find((line) => voucherLineNeedsSetup(line, cart.currency_code)) ??
      voucherLines[0])?.id ?? null

  const lineLabels = {
    remove: lt("odebrat"),
    removeBundle: lt("odebrat.sadu"),
    perPiece: lt("za-kus"),
    save: lt("pozdeji"),
    saveEdit: editableItem(blocks.lines, "pozdeji"),
    removeEdit: editableItem(blocks.lines, "odebrat"),
    removeBundleEdit: editableItem(blocks.lines, "odebrat.sadu"),
    perPieceEdit: editableItem(blocks.lines, "za-kus"),
  }

  const pt = (label: keyof typeof PROMO) => itemText(blocks.promo, label, PROMO[label])
  let productIndex = 0

  return (
    <div className={s.grid}>
      <div className={s.col}>
        <div className={s.ttl}>
          <h1 {...editable(head, "title")}>{title}</h1>
          <p className={s.cnt}>
            <b>
              {count} {kus(count)}
            </b>{" "}
            · {money(Number(cart.item_subtotal ?? cart.item_total ?? 0))}
          </p>
        </div>

        {/* Kam doručujeme a jak lze platit — nejpozději na začátku objednávky
            (§ 11a ZOS). Znění z administrace › Texty obchodu. */}
        {(notes.packing || notes.delivery || notes.payments) && (
          <p className={s.lead} data-testid="cart-delivery-note">
            {notes.packing && <span>{notes.packing} </span>}
            {notes.delivery && <strong>{notes.delivery}</strong>}
            {notes.delivery && notes.payments ? " " : null}
            {notes.payments}
          </p>
        )}

        <TextSlot ids={["kosik.doruceni_cz", "kosik.platby_cz"]} className={s.lead} />

        {freeShipping && <FreeBar free={freeShipping} block={blocks.free} money={money} />}

        <ul className={s.lines} data-testid="items-table">
          {ordered.map((item) => {
            if (isPackagingLine(item)) {
              const owned = items.some(
                (other) => !isPackagingLine(other) && packagingFor(items, other) === item
              )
              if (owned) return null
              return (
                <li key={item.id} className={s.orphan} data-testid="packaging-row">
                  <span>Balné{Number(item.quantity) > 1 ? ` · ${item.quantity} ks` : ""}</span>
                  <b>{money(Number(item.total ?? Number(item.unit_price ?? 0) * item.quantity))}</b>
                </li>
              )
            }
            const index = productIndex++
            return (
              <FomLine
                key={item.id}
                item={item}
                index={index}
                currencyCode={currency}
                packaging={packagingFor(items, item)}
                madeToOrderTerms={madeToOrderTerms.find((lead) => lead.line_id === item.id) ?? null}
                availability={item.variant_id ? stock[item.variant_id] : undefined}
                voucherAnchor={Boolean(anchorLineId) && item.id === anchorLineId}
                canSave={signedIn}
                labels={lineLabels}
              />
            )
          })}
        </ul>

        <div className={s.under}>
          <Promo
            cart={cart}
            label={pt("nadpis")}
            placeholder={pt("placeholder")}
            button={pt("tlacitko")}
            edit={{
              label: editableItem(blocks.promo, "nadpis"),
              button: editableItem(blocks.promo, "tlacitko"),
            }}
          />
          <LocalizedClientLink href="/store" className={s.back}>
            <span {...editableItem(blocks.lines, "pokracovat")}>{lt("pokracovat")}</span>
          </LocalizedClientLink>
        </div>

        {!signedIn && <AccountPrompt block={blocks.account} fallback={notes.account} />}

        {upsellSection}
      </div>

      <aside className={s.sumbox} aria-label="Shrnutí objednávky">
        <Summary
          cart={cart}
          block={blocks.summary}
          shippingFrom={shippingFrom}
          freeShipping={freeShipping}
          seller={seller}
        />
      </aside>
    </div>
  )
}

/** Doprava zdarma (prototyp `.free`): věta, hranice a pruh s míčkem. */
function FreeBar({
  free,
  block,
  money,
}: {
  free: FreeShipping
  block?: CartBlocks["free"]
  money: (amount: number) => string
}) {
  const t = (label: keyof typeof FREE) => itemText(block, label, FREE[label])
  const ed = (label: keyof typeof FREE) => editableItem(block, label)
  const pct = free.reached ? 100 : free.percentage

  return (
    <div className={s.free} data-done={free.reached || undefined} aria-live="polite">
      <p>
        {free.reached ? (
          <>
            <b {...ed("splneno")}>{t("splneno")}</b> <span {...ed("splneno.konec")}>{t("splneno.konec")}</span>
          </>
        ) : (
          <>
            <span {...ed("chybi")}>{t("chybi")}</span> <b>{money(free.remaining)}</b>
          </>
        )}
      </p>
      <small>
        <span {...ed("zdarma-od")}>{t("zdarma-od")}</span> {money(free.target)}
      </small>
      <div
        className={s.track}
        style={{ "--p": `${pct.toFixed(1)}%` } as CSSProperties}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-label="Cesta k dopravě zdarma"
      >
        <i />
        <em />
      </div>
    </div>
  )
}

/** Výzva k přihlášení pro hosta — adresa se pak nemusí vyplňovat znovu. */
function AccountPrompt({ block, fallback }: { block?: CartBlocks["account"]; fallback?: string }) {
  const text = block?.bodyText?.trim() || fallback
  return (
    <div className={s.account}>
      <div>
        <h2 {...editable(block, "title")}>{block?.title?.trim() || ACCOUNT.nadpis}</h2>
        {text && <p {...editable(block, "body")}>{text}</p>}
      </div>
      <LocalizedClientLink
        href="/account?redirectTo=/cart"
        className={s.link}
        data-testid="sign-in-button"
      >
        <span {...editableItem(block, "tlacitko")}>{itemText(block, "tlacitko", ACCOUNT.tlacitko)}</span>
      </LocalizedClientLink>
    </div>
  )
}

/** „Přihoď k tomu" (prototyp `.ups`). */
function Upsell({
  products,
  block,
  countryCode,
}: {
  products: UpsellProduct[]
  block?: CartBlocks["upsell"]
  countryCode: string
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [added, setAdded] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)

  const add = async (product: UpsellProduct) => {
    if (!product.variantId) return
    setError(null)
    setBusy(product.id)
    const result = await addToCart({ variantId: product.variantId, quantity: 1, countryCode }).catch(
      () => ({ success: false as const, message: undefined })
    )
    setBusy(null)
    if (result?.success === false) setError("Přidat se to nepovedlo. Zkus to prosím znovu.")
    else setAdded((list) => [...list, product.id])
  }

  return (
    <section className={s.ups} aria-labelledby="fom-upsell">
      <h2 id="fom-upsell" className={s.upsTitle}>
        <span {...editable(block, "title")}>{block?.title?.trim() || UPSELL.nadpis}</span>
        <em {...editable(block, "headline")}>{block?.headline?.trim() || UPSELL.poznamka}</em>
      </h2>
      <ul className={s.upr}>
        {products.map((product, i) => {
          const isIn = added.includes(product.id)
          return (
            <li key={product.id} className={s.uc} data-in={isIn || undefined}>
              <LocalizedClientLink
                href={`/products/${product.handle}`}
                className={s.uth}
                data-variant={(i + 1) % 4}
                tabIndex={-1}
                aria-hidden="true"
              >
                {product.thumbnail ? (
                  <Image src={product.thumbnail} alt="" fill sizes="78px" className={s.uimg} />
                ) : (
                  <ProductIcon icon={product.icon} className={s.uicon} />
                )}
              </LocalizedClientLink>
              <div>
                <LocalizedClientLink href={`/products/${product.handle}`} className={s.uname}>
                  {product.title}
                </LocalizedClientLink>
                <small>
                  {product.from ? "od " : ""}
                  {product.price}
                </small>
              </div>
              {product.variantId ? (
                <button
                  type="button"
                  className={s.uadd}
                  onClick={() => add(product)}
                  disabled={busy !== null}
                  aria-label={`Přidat ${product.title} do košíku`}
                  aria-busy={busy === product.id || undefined}
                >
                  {isIn ? "✓" : "+"}
                </button>
              ) : (
                <LocalizedClientLink
                  href={`/products/${product.handle}`}
                  className={s.uadd}
                  aria-label={`Vybrat variantu: ${product.title}`}
                >
                  →
                </LocalizedClientLink>
              )}
            </li>
          )
        })}
      </ul>
      {error && (
        <p className={s.hintErr} role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
