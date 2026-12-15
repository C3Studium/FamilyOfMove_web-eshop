"use client"

import { editable } from "@c3studium/valecms/edit"
import { useTexty } from "@lib/context/texty"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { availabilityLabel, type Availability } from "@lib/util/availability"
import { backorderNote as ownBackorderNote, backorderWaitNote } from "@lib/util/backorder"
import { FOM_SHOP } from "@lib/fom-shop"
import { COMMISSION_CATEGORY_HANDLE } from "@lib/util/commission"
import { DOBIRKA_COUNTRIES, productAllowsDobirka } from "@lib/util/dobirka"
import { isGiftVoucherProduct } from "@lib/util/gift-voucher-code"
import { depositPercentageFor, productionMaxDaysFor } from "@lib/util/made-to-order"
import { inquiryHref } from "@lib/util/price-on-request"
import { isCustomAmountVoucher } from "@lib/util/voucher-amount"
import type { HttpTypes } from "@medusajs/types"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { ChromeContext } from "@modules/layout/FomChrome/context"
import { CartIcon } from "@modules/layout/FomChrome/icons"
import BundleActions from "@modules/products/components/bundle-actions"
import MadeToOrderPanel from "@modules/products/components/made-to-order"
import {
  MadeToOrderAddNotice,
  MadeToOrderBadge,
  MadeToOrderSteps,
} from "@modules/products/components/made-to-order-notice"
import { useContext, useEffect, useId, useRef, useState, type CSSProperties, type RefObject } from "react"

import BuyNow from "./BuyNow"
import { copyOf } from "./copy"
import { PriceNotes, PriceTag, type PriceInfo } from "./Price"
import type { ProductViewProps } from "./ProductView"
import Restock from "./Restock"
import Save from "./Save"
import { swatchOf, type OptionMap } from "./shared"
import { tornNote } from "./torn"
import s from "./buy.module.scss"

export type Opt = { id: string; title: string; kind: "color" | "size" | "other"; values: string[] }

export type AddState =
  | { kind: "idle" }
  | { kind: "adding" }
  | { kind: "added" }
  | { kind: "error"; message: string }

/* Tabulka velikostí z prototypu (demo čísla — ve Studiu blok `produkt.velikosti`). */
const SIZE_TABLE: [string, string][] = [
  ["S", "52 / 68 / 62"],
  ["M", "55 / 70 / 63"],
  ["L", "58 / 72 / 64"],
  ["XL", "61 / 74 / 65"],
  ["XXL", "64 / 76 / 66"],
]

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ")

/** „Skladem 3 ks" / „Poslední kus" / „Na objednávku" / „Prodáno" (dosavadní slovník). */
const stockText = (availability: Availability, variant?: HttpTypes.StoreProductVariant) => {
  const pieces = variant?.manage_inventory ? (variant.inventory_quantity ?? 0) : null
  if (availability === "in-stock" && pieces && pieces > 0) return `Skladem ${pieces} ks`
  return availabilityLabel[availability]
}

type BuyBoxProps = ProductViewProps & {
  opts: Opt[]
  chosen: OptionMap
  choose: (opt: Opt, value: string) => void
  valueState: (opt: Opt, value: string) => "ok" | "sold" | "missing"
  selectedVariant?: HttpTypes.StoreProductVariant
  missing: Opt[]
  missingPing: number
  availability: Availability
  inStock: boolean
  quantity: number
  maxQuantity: number
  setQuantity: (n: number) => void
  addState: AddState
  /** Přidá do košíku; `true` = povedlo se (host „Koupit hned" pak jde do pokladny). */
  onAdd: () => Promise<boolean> | void
  onHot: (on: boolean) => void
  onMissing: () => void
  buyRef: RefObject<HTMLDivElement | null>
  optsRef: RefObject<HTMLDivElement | null>
  isMadeToOrder: boolean
  priceOnRequestFlag: boolean
  priceInfo: PriceInfo
}

/**
 * Pravý sloupec (prototyp `.rgt`): cenovka, barva, velikost s tabulkou,
 * počet, „Do košíku", uložit, „Koupit hned", ✓ řádky a prodávající.
 *
 * Logika a právní věty z dosavadní stránky výrobku (`ProductPage/…/details`):
 * zakázka (panel, štítek, kroky, poučení o vyloučení odstoupení), poukazy,
 * balíčky, cena po domluvě, výrobek bez ceny (poptávka), kus s vadou,
 * dobírka, balné, čekání u zboží na objednávku a hlídání naskladnění.
 */
export default function BuyBox(props: BuyBoxProps) {
  const {
    product,
    region,
    countryCode,
    categoryHandles,
    bundle,
    wishlistItems,
    isAuthenticated,
    hasSavedAddress,
    productionProfile,
    blocks,
    opts,
    chosen,
    choose,
    valueState,
    selectedVariant,
    missing,
    missingPing,
    availability,
    inStock,
    quantity,
    maxQuantity,
    setQuantity,
    addState,
    onAdd,
    onHot,
    onMissing,
    buyRef,
    optsRef,
    isMadeToOrder,
    priceOnRequestFlag,
    priceInfo,
  } = props
  useEditRerender()
  const texty = useTexty()
  const chrome = useContext(ChromeContext)
  const { t, ed } = copyOf(blocks.nakup)
  const id = useId()
  const meta = (product.metadata ?? {}) as Record<string, unknown>

  /* FOM: zakázky a poškozené kusy v e-shopu nejsou (lib/fom-shop.ts). */
  const isCommission = FOM_SHOP.madeToOrder && categoryHandles.includes(COMMISSION_CATEGORY_HANDLE)
  const showMtoNotice = FOM_SHOP.madeToOrder && (isMadeToOrder || isCommission || Boolean(meta.made_to_order))
  const isVoucher = !bundle && isCustomAmountVoucher(meta)
  const isGiftVoucher = !bundle && isGiftVoucherProduct(meta)
  const priced = (v?: HttpTypes.StoreProductVariant) => v?.calculated_price?.calculated_amount != null
  /* Bez ceny a bez vlajky „Cena po domluvě" → poptávka, ne košík. */
  const noPrice =
    !priceOnRequestFlag && (selectedVariant ? !priced(selectedVariant) : !(product.variants ?? []).some(priced))
  const deposit = isMadeToOrder ? depositPercentageFor(productionProfile, selectedVariant?.id) : null
  const maxDays = isMadeToOrder ? productionMaxDaysFor(productionProfile, selectedVariant?.id) : null
  const codAllowed =
    productAllowsDobirka(product) &&
    !isMadeToOrder &&
    !isCommission &&
    DOBIRKA_COUNTRIES.has(String(countryCode).toLowerCase())
  const plainGoods = !bundle && !isMadeToOrder && !isCommission && !isVoucher && !isGiftVoucher

  /* Věta o čekání — jako dosavadní CTA: vyprodaný kus celou větou, kus skladem
     s možností doobjednat jen vlastní větou výrobku. */
  const own = ownBackorderNote(product)
  const wait =
    !plainGoods
      ? null
      : availability === "made-to-order"
        ? backorderWaitNote(product, texty["produkt.cekani"]) || null
        : own && selectedVariant?.allow_backorder && (availability === "in-stock" || availability === "last-one")
          ? `Další kusy na objednávku — ${own.charAt(0).toLocaleLowerCase("cs")}${own.slice(1)}`
          : null

  const clearanceDamage =
    FOM_SHOP.clearance && typeof meta.clearance_damage === "string" ? meta.clearance_damage.trim() : ""
  const variantMeta = (selectedVariant?.metadata ?? null) as Record<string, unknown> | null
  const variantNote = typeof variantMeta?.note === "string" ? variantMeta.note.trim() : ""

  /* Chybějící volba: rámeček zatřese a ukáže hlášku (prototyp `.box.err`). */
  const [shake, setShake] = useState<string | null>(null)
  const firstPing = useRef(missingPing)
  useEffect(() => {
    if (missingPing === firstPing.current) return
    setShake(null)
    const raf = requestAnimationFrame(() => setShake(missing[0]?.id ?? null))
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missingPing])
  useEffect(() => {
    if (shake && chosen[shake]) setShake(null)
  }, [chosen, shake])

  const [tableOpen, setTableOpen] = useState(false)

  const colorOpt = opts.find((opt) => opt.kind === "color")
  const colorValue = colorOpt ? chosen[colorOpt.id]?.toLocaleLowerCase("cs") : undefined
  const otherValues = opts
    .filter((opt) => opt.kind !== "color" && opt.values.length > 1)
    .map((opt) => chosen[opt.id])
    .filter(Boolean) as string[]
  const summaryValues = colorValue ? [...otherValues, colorValue] : otherValues
  const stock = bundle ? (inStock ? "K dispozici" : "Na dotaz") : stockText(availability, selectedVariant)

  const cmsRows = (blocks.velikosti?.items ?? [])
    .map((item, i) => ({ size: item.label?.trim() ?? "", raw: item.value ?? "", path: `items.${i}.value` as string | undefined }))
    .filter((row) => row.size)
  const tableRows = (cmsRows.length ? cmsRows : SIZE_TABLE.map(([size, raw]) => ({ size, raw, path: undefined })))
    .map((row) => ({ size: row.size, values: row.raw.split("/").map((v) => v.trim()), path: row.path }))
  const tableHead = (blocks.velikosti?.headline?.trim() || "Šířka / Délka / Rukáv").split("/").map((v) => v.trim())

  const merchantName = chrome?.data.merchant.name?.trim() || "Family of Move z.s."

  const addLabel =
    addState.kind === "added"
      ? t("pridano", "Přidáno")
      : addState.kind === "adding"
        ? t("pridavame", "Přidáváme…")
        : !inStock && !missing.length
          ? availabilityLabel["sold-out"]
          : t("pridat", "Do košíku")

  /* Výchozí „Do košíku" (ne Přidáno / Přidáváme / Vyprodáno) — jen ten má krátkou podobu. */
  const plainAdd = addState.kind !== "added" && addState.kind !== "adding" && (inStock || missing.length > 0)

  return (
    <div className={s.box}>
      <h2 id="fom-product-detail" className={s.h2} {...ed("nadpis")}>
        {t("nadpis", "Detail")}
      </h2>

      <div className={s.sum} style={{ "--nc": tornNote(300) } as CSSProperties}>
        <PriceTag
          info={priceInfo}
          label={t("cena", "Cena")}
          voucher={isVoucher}
          product={product}
          className={s.price}
          wasClassName={s.was}
          saleClassName={s.sale}
        />
        <p>
          <b>{bundle?.title || product.title}</b>
          {bundle ? (
            <span>{`${bundle.items.length} kusy dohromady`}</span>
          ) : summaryValues.length ? (
            <span>
              {summaryValues.slice(0, -1).join(" · ")}
              {summaryValues.length > 1 && " · "}
              <em>{summaryValues[summaryValues.length - 1]}</em>
            </span>
          ) : null}
          <span>
            <span {...ed("dph")}>{t("dph", "vč. DPH")}</span> · <i className={s.dot} data-state={availability} aria-hidden="true" />
            <span data-testid="product-stock-status">{stock}</span>
          </span>
        </p>
      </div>
      <PriceNotes info={priceInfo} className={s.priceNotes} />

      {clearanceDamage && (
        <div className={s.damage}>
          <small>Poškození</small>
          <p>{clearanceDamage}</p>
        </div>
      )}

      {bundle ? (
        <div className={s.legacy}>
          <BundleActions
            bundle={bundle}
            region={region}
            wishlistVariantId={selectedVariant?.id}
            wishlistItems={wishlistItems}
            isAuthenticated={isAuthenticated}
          />
        </div>
      ) : (
        <>
          <div ref={optsRef}>
            {opts
              .filter((opt) => opt.values.length > 1)
              .map((opt) => {
                const err = shake === opt.id
                const errId = `${id}-${opt.id}-err`
                return (
                  <div className={s.row} key={opt.id}>
                    <header>
                      {opt.kind === "color" ? <span {...ed("barva")}>{t("barva", "Barva")}</span> : opt.kind === "size" ? <span {...ed("velikost")}>{t("velikost", "Velikost")}</span> : opt.title}
                      {opt.kind === "color" ? (
                        <span className={s.current}>{chosen[opt.id] ?? ""}</span>
                      ) : opt.kind === "size" && tableRows.length > 0 ? (
                        <button
                          type="button"
                          aria-expanded={tableOpen}
                          aria-controls={`${id}-tbl`}
                          onClick={() => setTableOpen((o) => !o)}
                        >
                          <span {...ed("tabulka")}>{t("tabulka", "Tabulka velikostí")}</span>
                        </button>
                      ) : null}
                    </header>
                    <div className={cx(s.optBox, err && s.err)} aria-describedby={err ? errId : undefined}>
                      {opt.kind === "color" ? (
                        <div className={s.sw} role="group" aria-label={opt.title}>
                          {opt.values.map((value) => {
                            const hex = swatchOf(value)
                            const state = valueState(opt, value)
                            return (
                              <button
                                key={value}
                                type="button"
                                aria-pressed={chosen[opt.id] === value}
                                aria-label={state === "ok" ? value : `${value} (vyprodáno)`}
                                title={value}
                                data-unknown={hex ? undefined : true}
                                data-sold={state !== "ok" || undefined}
                                style={hex ? ({ "--c": hex } as CSSProperties) : undefined}
                                onClick={() => choose(opt, value)}
                              >
                                {!hex && <span>{value.slice(0, 2)}</span>}
                              </button>
                            )
                          })}
                        </div>
                      ) : (
                        <div
                          className={cx(s.sz, opt.kind !== "size" && s.szFree)}
                          role="group"
                          aria-label={opt.title}
                        >
                          {opt.values.map((value) => {
                            const state = valueState(opt, value)
                            return (
                              <button
                                key={value}
                                type="button"
                                aria-pressed={chosen[opt.id] === value}
                                disabled={state !== "ok"}
                                title={state === "sold" ? "Vyprodáno" : state === "missing" ? "V této barvě není" : undefined}
                                onClick={() => choose(opt, value)}
                              >
                                {value}
                              </button>
                            )
                          })}
                        </div>
                      )}
                      {opt.kind === "size" && tableRows.length > 0 && (
                        <div className={s.table} id={`${id}-tbl`} data-open={tableOpen || undefined}>
                          <div inert={!tableOpen}>
                            <table>
                              <thead>
                                <tr>
                                  <th>Vel.</th>
                                  {tableHead.map((head) => (
                                    <th key={head}>{head}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {tableRows.map((row) => (
                                  <tr
                                    key={row.size}
                                    data-on={chosen[opt.id] === row.size || undefined}
                                    {...(row.path ? editable(blocks.velikosti, row.path) : {})}
                                  >
                                    <td>{row.size}</td>
                                    {row.values.map((value, i) => (
                                      <td key={i}>{/\d$/.test(value) ? `${value} cm` : value}</td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>
                    {err && (
                      <p className={s.errmsg} id={errId} role="alert">
                        {opt.kind === "size" ? (
                          <span {...ed("vyber-velikost")}>{t("vyber-velikost", "Vyber prosím velikost.")}</span>
                        ) : (
                          `Vyber prosím: ${opt.title.toLocaleLowerCase("cs")}.`
                        )}
                      </p>
                    )}
                    {opt.kind === "size" && (
                      <p className={s.fit}>
                        <b {...ed("sedi.stitek")}>{t("sedi.stitek", "Jak sedí?")}</b>{" "}
                        {typeof meta.fit === "string" && meta.fit.trim() ? (
                          meta.fit.trim()
                        ) : (
                          <span {...ed("sedi.text")}>{t("sedi.text", "Volný střih — ber svou obvyklou velikost.")}</span>
                        )}
                      </p>
                    )}
                  </div>
                )
              })}
          </div>

          {variantNote && <p className={s.small}>{variantNote}</p>}

          {FOM_SHOP.madeToOrder && isMadeToOrder && productionProfile && (
            <div className={s.legacy}>
              <MadeToOrderPanel
                profile={productionProfile}
                variantId={selectedVariant?.id}
                unitAmount={priceOnRequestFlag ? null : (selectedVariant?.calculated_price?.calculated_amount ?? null)}
                currencyCode={region?.currency_code ?? "czk"}
                priceOnRequest={priceOnRequestFlag}
              />
            </div>
          )}
          {showMtoNotice && (
            <div className={s.legacy}>
              <MadeToOrderBadge depositPercentage={deposit} maxDays={maxDays} priceOnRequest={priceOnRequestFlag} />
            </div>
          )}
          {isGiftVoucher && !noPrice && (
            <p className={s.small} data-testid="voucher-setup-note">
              {isVoucher ? "Hodnotu poukazu, jeho podobu" : "Podobu poukazu"} (elektronický e-mailem, nebo vytištěný), komu
              je a věnování nastavíte v košíku.
            </p>
          )}

          {noPrice ? (
            <div className={s.inquiry} data-testid="price-on-request">
              <LocalizedClientLink href={inquiryHref(product.handle)} className={s.add} data-testid="inquiry-link">
                <span>Poptat</span>
                <svg viewBox="0 0 22 12" aria-hidden="true">
                  <path d="M0 6h20M15 1l5 5-5 5" />
                </svg>
              </LocalizedClientLink>
              <p className={s.small}>{texty["products.details_3"]}</p>
            </div>
          ) : (
            <>
              <div className={s.buy} ref={buyRef}>
                <div className={s.qty} role="group" aria-label="Počet kusů">
                  <button
                    type="button"
                    aria-label="Méně"
                    disabled={quantity <= 1}
                    onClick={() => setQuantity(Math.max(1, quantity - 1))}
                  >
                    −
                  </button>
                  <output aria-live="polite">{quantity}</output>
                  <button
                    type="button"
                    aria-label="Více"
                    disabled={quantity >= maxQuantity}
                    onClick={() => setQuantity(Math.min(maxQuantity, quantity + 1))}
                  >
                    +
                  </button>
                </div>
                <button
                  type="button"
                  className={s.add}
                  data-ok={addState.kind === "added" || undefined}
                  data-testid="add-product-button"
                  aria-busy={addState.kind === "adding" || undefined}
                  disabled={addState.kind === "adding" || (!inStock && !missing.length)}
                  onClick={() => void onAdd()}
                  onPointerEnter={(event) => event.pointerType === "mouse" && onHot(true)}
                  onPointerLeave={() => onHot(false)}
                  onFocus={() => onHot(true)}
                  onBlur={() => onHot(false)}
                >
                  <span className={plainAdd ? s.addLong : undefined}>{addLabel}</span>
                  {/* Telefon na šířku: krátce „Přidat" s košíkem; jinde skryté. */}
                  {plainAdd && <span className={s.addShort}>{t("pridat.kratce", "Přidat")}</span>}
                  <span className={s.pl} aria-hidden="true">
                    {addState.kind === "added" ? "✓" : "+"}
                  </span>
                  {plainAdd && <CartIcon className={s.addIc} />}
                </button>
                <Save
                  variantId={selectedVariant?.id}
                  wishlistItems={wishlistItems}
                  isAuthenticated={isAuthenticated}
                  className={s.save}
                  label={t("ulozit", "Uložit na později")}
                  onMissingVariant={onMissing}
                />
              </div>
              {addState.kind === "error" && (
                <p className={s.errmsg} role="alert">
                  {addState.message}
                </p>
              )}
              {plainGoods && !noPrice && inStock && (
                <BuyNow
                  variantId={selectedVariant?.id}
                  quantity={quantity}
                  countryCode={countryCode}
                  handle={product.handle}
                  initialEligible={Boolean(isAuthenticated && hasSavedAddress)}
                  disabled={addState.kind === "adding"}
                  onMissingVariant={onMissing}
                  className={s.buynow}
                  errorClassName={s.errmsg}
                  label={t("koupit", "Koupit hned")}
                  sub={t("koupit.popis", "rychlá pokladna na uloženou adresu")}
                  guestSub={t("koupit.host", "rovnou do pokladny")}
                  onGuest={async () => (await onAdd()) === true}
                />
              )}
            </>
          )}

          {priceOnRequestFlag && (
            <p className={s.small} data-testid="price-on-request-inquiry">
              Nejdřív se zeptat?{" "}
              <LocalizedClientLink href={inquiryHref(product.handle)} data-testid="inquiry-link">
                Napište nám
              </LocalizedClientLink>
            </p>
          )}
          {showMtoNotice && (
            <div className={s.legacy}>
              <MadeToOrderAddNotice />
              <MadeToOrderSteps maxDays={maxDays} />
            </div>
          )}

          {selectedVariant && !inStock && (
            <Restock
              variantId={selectedVariant.id}
              name={selectedVariant.title || product.title || "tenhle kousek"}
              block={blocks.hlidani}
            />
          )}
        </>
      )}

      <div className={s.meta}>
        {(availability === "in-stock" || availability === "last-one") && plainGoods && (
          <span {...ed("odeslani")}>{t("odeslani", "Skladem, odesíláme do 2 pracovních dnů")}</span>
        )}
        {wait && <span data-testid="backorder-note">{wait}</span>}
        {!showMtoNotice && <span {...ed("vraceni")}>{t("vraceni", "Vrácení do 14 dnů")}</span>}
      </div>

      {(!codAllowed || priceInfo.packaging > 0) && (
        <div className={s.notes}>
          {!codAllowed && <p>Nelze objednat na dobírku.</p>}
          {priceInfo.packaging > 0 && (
            <p data-testid="product-packaging-note" {...ed("balne")}>
              {t("balne", "Každý kus balíme zvlášť proti poškození.")}
            </p>
          )}
        </div>
      )}

      <p className={s.legal}>
        <span>
          <span {...ed("prodava")}>{t("prodava", "Prodává")}</span> {merchantName}
        </span>
        <LocalizedClientLink href="/smluvni-podminky">Obchodní podmínky</LocalizedClientLink>
        <LocalizedClientLink href="/doprava-a-platba">Doprava a platba</LocalizedClientLink>
        <LocalizedClientLink href="/ochrana-osobnich-udaju">Ochrana údajů</LocalizedClientLink>
      </p>
    </div>
  )
}
