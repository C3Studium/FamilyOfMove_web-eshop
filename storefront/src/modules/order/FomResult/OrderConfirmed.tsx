import { Fragment } from "react"
import type { HttpTypes } from "@medusajs/types"
import Image from "next/image"

import { isDobirkaPayment, isPickupPayment, paymentMethodTitle } from "@lib/constants"
import type { CommissionBalance, CommissionCancellation } from "@lib/data/made-to-order"
import type { OrderDocument } from "@lib/data/order-documents"
import type { OrderProgress } from "@lib/data/order-progress"
import { getContactEmails } from "@lib/data/site-copy"
import { getMerchantIdentity } from "@lib/data/merchant"
import { getTexty } from "@lib/data/texty"
import { translateStatus } from "@lib/i18n/statuses"
import { orderTermsRef } from "@lib/legal/order-terms"
import { isCarrierShippingMethod } from "@lib/util/carrier"
import { withdrawBlockText, type OrderClaims } from "@lib/util/claims"
import { isMadeToOrderLine } from "@lib/util/commission"
import { PLATCE_DPH } from "@lib/util/dph"
import { commissionsOf, type CommissionNote } from "@lib/util/made-to-order"
import { convertToLocale } from "@lib/util/money"
import {
  dobirkaFeeSubtotal,
  isPackagingLine,
  packagingSubtotal,
  productLines,
  withPackagingUnderProducts,
} from "@lib/util/packaging"
import { pickupPointLabel } from "@lib/util/pickup-point"
import {
  hasPriceOnRequestLine,
  isPriceOnRequestLine,
  isZeroPayment,
  PRICE_ON_REQUEST_LINE_LABEL,
  PRICE_ON_REQUEST_ORDER_NOTE,
  VOUCHER_PAYMENT_TITLE,
  ZERO_PAYMENT_STATUS,
  ZERO_PAYMENT_TITLE,
  zeroPaymentTitle,
} from "@lib/util/price-on-request"
import type { CopyBlocks } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { packagingFor } from "@modules/common/components/packaging-line"
import CarrierDamageNotice from "@modules/order/components/carrier-damage"
import ClaimsSummary from "@modules/order/components/claim-status/summary"
import CommissionList from "@modules/order/components/commission-list"
import OrderProgressPanel from "@modules/order/components/order-progress"
import { withdrawalHref } from "@modules/order/components/withdrawal/href"

import { kus } from "./copy"
import { HelpBox, OrderHero } from "./OrderHero"
import { ResultPage } from "./parts"
import s from "./style.module.scss"

/*
 * Potvrzení objednávky (/order/[id]/confirmed) v podobě FoM — prototyp
 * #potvrzeno nahoře, pod ním všechno, co stránka uměla dřív (data
 * a pravidla 1:1 z `order-completed-template.tsx`): stav objednávky,
 * úprava / odstoupení (§ 1829, § 1830a OZ) / reklamace s podepsaným
 * tokenem, reklamace a vrácení, poškození přepravou, doručení a platba,
 * dokumenty ke stažení, položky se značkou zaplaceno/záloha, souhrn,
 * zakázky (CommissionList) a kontakt.
 *
 * Studio (stránka `kosik`): `objednavka.potvrzeno` (viz copy.ts CONFIRMED),
 * `objednavka.pomoc` (title, headline).
 */
type Props = {
  order: HttpTypes.StoreOrder
  progress?: OrderProgress | null
  progressFallback?: string
  commissionNotes?: CommissionNote[] | null
  commissionBalance?: CommissionBalance | null
  commissionCancellation?: CommissionCancellation | null
  commissionNotesById?: Record<string, CommissionNote[]> | null
  selfServiceToken?: string | null
  claims?: OrderClaims | null
  documents?: OrderDocument[] | null
  copy?: CopyBlocks
  /** Výsledek platby z brány (`?platba=`) — vykreslí ho stránka nad tímhle. */
  notice?: React.ReactNode
}

const formatDate = (date: string | Date) =>
  new Intl.DateTimeFormat("cs-CZ", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(date))

export default async function OrderConfirmed({
  order,
  progress = null,
  progressFallback = "Přijato",
  commissionNotes = null,
  commissionBalance = null,
  commissionCancellation,
  commissionNotesById = null,
  selfServiceToken = null,
  claims = null,
  documents = null,
  copy,
  notice,
}: Props) {
  const [texty, { objednavky: orderEmail }, merchant, terms] = await Promise.all([
    getTexty(),
    getContactEmails(),
    getMerchantIdentity(),
    orderTermsRef(order),
  ])

  const money = (amount?: number | null) =>
    convertToLocale({ amount: amount ?? 0, currency_code: order.currency_code })

  const packaging = packagingSubtotal(order.items)
  const dobirkaFee = dobirkaFeeSubtotal(order.items)
  const items = withPackagingUnderProducts(
    [...(order.items ?? [])].sort((a, b) => ((a.created_at ?? "") > (b.created_at ?? "") ? -1 : 1))
  )
  const goods = productLines(items)
  const pieces = goods.reduce((count, item) => count + item.quantity, 0)
  const payment = order.payment_collections?.[0]?.payments?.[0]
  const shippingMethod = order.shipping_methods?.at(-1) as
    | (HttpTypes.StoreOrderShippingMethod & { amount?: number })
    | undefined
  const orderNumber = String(order.display_id).padStart(4, "0")
  const pickupPoint = pickupPointLabel(order.metadata as Record<string, unknown> | undefined)

  const orderStatusLabel =
    progress?.status?.label ||
    progress?.stage_label ||
    progressFallback ||
    translateStatus(order.fulfillment_status, "fulfillment", "cs")
  const paymentStatus = translateStatus(order.payment_status, "payment", "cs")
  const paymentTitle = payment
    ? isZeroPayment(payment)
      ? zeroPaymentTitle(order as any)
      : paymentMethodTitle(payment.provider_id)
    : "Čeká na přiřazení"

  /* Zakázka se platí na dvakrát — stav doplatku přednostně z `/balance`. */
  const paidNow = (order.payment_collections ?? [])
    .flatMap((collection: any) => collection?.payments ?? [])
    .reduce((sum: number, p: any) => sum + (Number(p?.amount) || 0), 0)
  const fallbackRemaining = Math.max(0, (order.total ?? 0) - paidNow)
  const isCommission = commissionBalance?.is_commission ?? commissionNotes != null
  const outstanding =
    typeof commissionBalance?.outstanding === "number"
      ? commissionBalance.outstanding
      : fallbackRemaining
  const depositPaid =
    typeof commissionBalance?.deposit_paid === "number" && commissionBalance.deposit_paid > 0
      ? commissionBalance.deposit_paid
      : paidNow
  const showDeposit = isCommission && outstanding > 0.005

  const commissionByLine = new Map(
    commissionsOf(commissionBalance)
      .filter((commission) => commission.line_item_id)
      .map((commission) => [commission.line_item_id as string, commission])
  )
  const plainGoodsPaid = paidNow > 0.005 && (isCommission || paidNow >= (order.total ?? 0) - 0.5)
  const paidStateOf = (item: any): { kind: "paid" | "deposit"; amount?: number } | null => {
    const commission = commissionByLine.get(item.id)
    if (commission) {
      const paid = (commission.deposit_paid ?? 0) + (commission.balance_paid ?? 0)
      if (paid <= 0.005) return null
      return (commission.outstanding ?? 0) > 0.005
        ? { kind: "deposit", amount: commission.deposit_paid ?? paid }
        : { kind: "paid" }
    }
    if (isMadeToOrderLine(item)) {
      return showDeposit ? { kind: "deposit", amount: depositPaid } : plainGoodsPaid ? { kind: "paid" } : null
    }
    return plainGoodsPaid ? { kind: "paid" } : null
  }

  /* Platba až při převzetí (osobní odběr, dobírka) — říct KDE, ne „autorizováno". */
  const paysLater =
    order.payment_status !== "captured" &&
    (isPickupPayment(payment?.provider_id) || isDobirkaPayment(payment?.provider_id))
  const payLaterLabel = isPickupPayment(payment?.provider_id)
    ? "Platba až na místě"
    : "Platba při převzetí (dobírka)"
  const priceOnRequestOrder = hasPriceOnRequestLine(order.items as any)
  const awaitingAgreedPrice = priceOnRequestOrder && paidNow <= 0.005
  const paidByVoucher =
    !priceOnRequestOrder && Number(order.total ?? 0) <= 0.005 && (order.items?.length ?? 0) > 0
  const paymentStatusLabel = showDeposit
    ? "Záloha zaplacena"
    : awaitingAgreedPrice
      ? ZERO_PAYMENT_STATUS
      : paidByVoucher
        ? "Zaplaceno"
        : paysLater
          ? payLaterLabel
          : paymentStatus
  const paymentMethodLabel =
    !payment && awaitingAgreedPrice
      ? ZERO_PAYMENT_TITLE
      : !payment && paidByVoucher
        ? VOUCHER_PAYMENT_TITLE
        : paymentTitle

  /* Odstoupení (§ 1829, tlačítko § 1830a OZ) — server říká, zda to jde. */
  const hasClaims = Boolean(claims && claims.requests.length > 0)
  const withdrawBlocked = claims ? claims.all_made_to_order || !claims.can_withdraw : false
  const withdrawBlockedText = claims ? withdrawBlockText(claims) : null

  /* Kam a jak to půjde — pro krok 03 v hlavičce. */
  const carrier = isCarrierShippingMethod(order as any)
  const hasShipping = (order.shipping_methods?.length ?? 0) > 0
  const delivery = {
    kind: carrier ? ("carrier" as const) : hasShipping ? ("pickup" as const) : ("none" as const),
    where: pickupPoint ? `na výdejní místo ${pickupPoint}` : "na tvou adresu",
  }
  const firstName = order.shipping_address?.first_name || order.billing_address?.first_name || ""
  const hasMadeToOrder = (order.items ?? []).some((item) => isMadeToOrderLine(item as any))

  return (
    <ResultPage outcome="ok" lastLabel="Hotovo" testId="order-complete-container">
      {notice}
      <OrderHero
        block={copy?.["objednavka.potvrzeno"]}
        name={firstName}
        email={order.email ?? ""}
        orderNumber={orderNumber}
        recap={{
          total: money(order.total),
          shipping: shippingMethod?.name || (hasShipping ? "Ještě upřesníme" : "Bez dopravy"),
          payment: `${paymentMethodLabel} · ${paymentStatusLabel}`,
        }}
        delivery={delivery}
        commission={hasMadeToOrder}
      >
        {/* Znění z administrace; `{{email}}` = adresa zákazníka, zvýrazněná. */}
        {texty["objednavka.potvrzeni"] ? (
          <p className={s.lead2}>
            {texty["objednavka.potvrzeni"].split("{{email}}").map((part, index, all) => (
              <Fragment key={index}>
                {part}
                {index < all.length - 1 ? <strong>{order.email}</strong> : null}
              </Fragment>
            ))}
          </p>
        ) : null}
      </OrderHero>

      <div className={s.detail}>
        {/* ── stav + co s objednávkou ── */}
        <section className={s.block} aria-label="Stav objednávky">
          <OrderProgressPanel progress={progress} fallbackLabel={progressFallback} />

          {selfServiceToken && (
            <div className={s.self}>
              <p className={s.kicker}>Potřebuješ s objednávkou něco udělat?</p>
              <div className={s.selfActions}>
                <LocalizedClientLink
                  className={s.pill}
                  href={`/order/${order.id}/edit?token=${selfServiceToken}`}
                >
                  Upravit objednávku
                </LocalizedClientLink>
                {!withdrawBlocked && (
                  <LocalizedClientLink className={s.pill} href={withdrawalHref(order.id, selfServiceToken)}>
                    Odstoupit od smlouvy
                  </LocalizedClientLink>
                )}
                {!hasClaims && (
                  <LocalizedClientLink
                    className={`${s.pill} ${s.pillGhost}`}
                    href={`/order/${order.id}/refund?token=${selfServiceToken}&kind=reklamace`}
                  >
                    Reklamace nebo vrácení
                  </LocalizedClientLink>
                )}
              </div>
              {!withdrawBlocked && (
                <p className={s.small}>
                  Rozmysleli jste si to? Od smlouvy můžete odstoupit bez udání důvodu{" "}
                  {claims?.withdrawal?.deadline_text
                    ? `do ${claims.withdrawal.deadline_text} (14 dnů od převzetí zboží)`
                    : claims?.withdrawal?.takeover_basis === "in_transit"
                      ? "— lhůta 14 dnů poběží od převzetí zboží"
                      : "— i před odesláním; lhůta 14 dnů poběží od převzetí zboží"}
                  .
                </p>
              )}
              {withdrawBlocked && withdrawBlockedText && (
                <p className={s.small}>
                  <strong>Odstoupení od smlouvy:</strong> {withdrawBlockedText}
                  {claims?.all_made_to_order ? " Napište nám, kdybyste se chtěli domluvit." : ""}
                </p>
              )}
            </div>
          )}

          {selfServiceToken && claims && hasClaims && (
            <ClaimsSummary
              orderId={order.id}
              token={selfServiceToken}
              claims={claims}
              currencyCode={order.currency_code}
            />
          )}

          <CarrierDamageNotice
            orderNumber={order.display_id}
            isCarrierDelivery={isCarrierShippingMethod(order as any)}
            stage="pending"
          />
        </section>

        {/* ── údaje ── */}
        <section className={s.facts} aria-label="Údaje objednávky">
          <div>
            <span>Vytvořeno</span>
            <b data-testid="order-date">{formatDate(order.created_at)}</b>
          </div>
          <div>
            <span>Stav objednávky</span>
            <b data-testid="order-status">{orderStatusLabel}</b>
          </div>
          <div>
            <span>Stav platby</span>
            <b>{paymentStatusLabel}</b>
          </div>
          <div>
            <span>Číslo objednávky</span>
            <b>#{orderNumber}</b>
          </div>
          {pickupPoint && (
            <div>
              <span>Výdejní místo</span>
              <b data-testid="order-pickup-point">{pickupPoint}</b>
            </div>
          )}
        </section>

        <div className={s.grid}>
          <div className={s.col}>
            {/* ── položky ── */}
            <section className={s.block} aria-labelledby="fom-order-items">
              <h2 id="fom-order-items" className={s.h2}>
                Co jsi objednal(a) <small>{pieces} {kus(pieces)}</small>
              </h2>
              <ul className={s.items} data-testid="products-table">
                {items.map((item) => {
                  if (isPackagingLine(item)) {
                    if (items.some((other: any) => !isPackagingLine(other) && packagingFor(items, other) === item)) {
                      return null
                    }
                    return (
                      <li key={item.id} className={s.fee} data-testid="packaging-row">
                        <span>Balné{item.quantity > 1 ? ` · ${item.quantity} ks` : ""}</span>
                        <b>{money((item as any).total ?? Number(item.unit_price ?? 0) * item.quantity)}</b>
                      </li>
                    )
                  }
                  const unitPrice = item.unit_price ?? 0
                  const lineTotal =
                    (item as HttpTypes.StoreOrderLineItem & { total?: number }).total ?? unitPrice * item.quantity
                  const agreedLater = isPriceOnRequestLine(item as any)
                  const pack = packagingFor(items, item)
                  const state = paidStateOf(item)
                  const variant = item.variant_title && !/^default/i.test(item.variant_title)
                    ? item.variant_title.replace(/\s*\/\s*/g, " · ")
                    : ""
                  return (
                    <li key={item.id} className={s.item} data-testid="product-row">
                      <span className={s.th} aria-hidden="true">
                        {item.thumbnail ? <Image src={item.thumbnail} alt="" fill sizes="64px" className={s.img} /> : null}
                      </span>
                      <div>
                        <h3 data-testid="product-name">{item.product_title || item.title}</h3>
                        <p className={s.meta}>
                          {variant && <span data-testid="product-variant">{variant} · </span>}
                          <span data-testid="product-quantity">
                            {item.quantity} × {agreedLater ? PRICE_ON_REQUEST_LINE_LABEL : money(unitPrice)}
                          </span>
                          {isMadeToOrderLine(item as any) ? " · na zakázku" : ""}
                        </p>
                        {pack && (
                          <p className={s.meta} data-testid="packaging-note">
                            Balné {money((pack as any).total ?? Number(pack.unit_price ?? 0) * pack.quantity)}
                          </p>
                        )}
                        {state && (
                          <span className={s.paid} data-state={state.kind} data-testid="item-paid-state">
                            {state.kind === "paid"
                              ? "✓ Zaplaceno"
                              : `Záloha zaplacena${state.amount ? ` · ${money(state.amount)}` : ""}`}
                          </span>
                        )}
                      </div>
                      <b className={s.itemTotal} data-price-on-request={agreedLater || undefined}>
                        {agreedLater ? PRICE_ON_REQUEST_LINE_LABEL : money(lineTotal)}
                      </b>
                    </li>
                  )
                })}
              </ul>
            </section>

            {/* ── doručení + platba ── */}
            <section className={s.cards} aria-label="Doručení a platba">
              <article className={s.card} data-testid="shipping-address-summary">
                <h3>Doručení</h3>
                {order.shipping_address?.address_1 ? (
                  <p>
                    <b>
                      {order.shipping_address?.first_name} {order.shipping_address?.last_name}
                    </b>
                    <br />
                    {order.shipping_address?.address_1}
                    {order.shipping_address?.address_2 ? `, ${order.shipping_address.address_2}` : ""}
                    <br />
                    {order.shipping_address?.postal_code} {order.shipping_address?.city}
                    <br />
                    {order.shipping_address?.country_code?.toUpperCase()}
                  </p>
                ) : null}
                <p data-testid="shipping-method-summary">
                  <span>Způsob dopravy</span>
                  <b>{shippingMethod?.name || "Ještě upřesníme"}</b>
                  {shippingMethod ? ` · ${money(shippingMethod.total ?? shippingMethod.amount)}` : ""}
                </p>
              </article>
              <article className={s.card} data-testid="shipping-contact-summary">
                <h3>Kontakt</h3>
                <p>
                  <b>{order.email}</b>
                  <br />
                  {order.shipping_address?.phone || "Telefon neuveden"}
                </p>
              </article>
              <article className={s.card}>
                <h3>Platba</h3>
                <p>
                  <span>Metoda</span>
                  <b data-testid="payment-method">{paymentMethodLabel}</b>
                </p>
                <p>
                  <span>Stav</span>
                  <b>{paymentStatusLabel}</b>
                </p>
                <p>
                  <span>{showDeposit ? "Zaplaceno teď" : "Částka"}</span>
                  <b data-testid="payment-amount">
                    {money(showDeposit ? paidNow : payment?.amount ?? order.total)}
                  </b>
                </p>
              </article>
            </section>

            {/* ── dokumenty ── */}
            {documents && documents.length > 0 && (
              <section className={s.block} data-testid="order-documents" aria-labelledby="fom-order-docs">
                <h2 id="fom-order-docs" className={s.h2}>
                  Ke stažení
                </h2>
                <ul className={s.docs}>
                  {documents.map((doc) => (
                    <li key={doc.key}>
                      <a href={doc.url} download={doc.filename} target="_blank" rel="noopener noreferrer">
                        <i aria-hidden="true">PDF</i>
                        <span>
                          <b>{doc.title}</b>
                          {doc.note ? <small>{doc.note}</small> : null}
                        </span>
                        <em aria-hidden="true">↓</em>
                      </a>
                    </li>
                  ))}
                </ul>
                {!documents.some((doc) => doc.key.startsWith("faktura")) && (
                  <p className={s.small}>Fakturu sem přidáme, jakmile ji vystavíme.</p>
                )}
              </section>
            )}

            {terms && (
              <p className={s.small} data-testid="order-terms">
                Obchodní podmínky:{" "}
                <LocalizedClientLink href={terms.href}>znění od {terms.validFrom}</LocalizedClientLink>
                {terms.pdfUrl && (
                  <>
                    {" · "}
                    <a href={terms.pdfUrl} target="_blank" rel="noopener noreferrer">
                      PDF
                    </a>
                  </>
                )}
              </p>
            )}
          </div>

          {/* ── souhrn + zakázky ── */}
          <aside className={s.rail} aria-label="Souhrn">
            <div className={s.sum}>
              <h2 className={s.sumTitle}>Souhrn</h2>
              <div className={s.rows}>
                <div>
                  <span>Mezisoučet</span>
                  <b>{money(order.item_total - (dobirkaFee ?? 0))}</b>
                </div>
                {packaging !== null && (
                  <>
                    <div className={s.sub}>
                      <span>Výrobky</span>
                      <b>{money(order.item_total - (packaging ?? 0) - (dobirkaFee ?? 0))}</b>
                    </div>
                    <div className={s.sub}>
                      <span>Balné</span>
                      <b>{money(packaging)}</b>
                    </div>
                  </>
                )}
                {order.discount_total > 0 && (
                  <div>
                    <span>Sleva</span>
                    <b>− {money(order.discount_total)}</b>
                  </div>
                )}
                {order.gift_card_total > 0 && (
                  <div>
                    <span>Dárkový poukaz</span>
                    <b>− {money(order.gift_card_total)}</b>
                  </div>
                )}
                <div>
                  <span>Doprava</span>
                  <b>{money(order.shipping_total)}</b>
                </div>
                {dobirkaFee !== null && (
                  <div>
                    <span>Platba na dobírku</span>
                    <b>{money(dobirkaFee)}</b>
                  </div>
                )}
                {PLATCE_DPH && (
                  <div>
                    <span>Daně</span>
                    <b>{money(order.tax_total)}</b>
                  </div>
                )}
              </div>
              <div className={s.total}>
                <span>
                  Celkem
                  {PLATCE_DPH && <small>vč. DPH</small>}
                </span>
                <b>{money(order.total)}</b>
              </div>
              {showDeposit && (
                <div className={s.rows}>
                  <div>
                    <span>Zaplaceno teď (záloha)</span>
                    <b>{money(depositPaid)}</b>
                  </div>
                  <div>
                    <span>Zbývá doplatit</span>
                    <b>{money(outstanding)}</b>
                  </div>
                </div>
              )}
              <p className={s.status}>
                <span>Platba</span>
                <b>{paymentStatusLabel}</b>
              </p>
              {awaitingAgreedPrice && (
                <p className={s.small} data-testid="order-price-on-request-note">
                  {PRICE_ON_REQUEST_ORDER_NOTE}
                </p>
              )}
            </div>

            <CommissionList
              orderId={order.id}
              balance={commissionBalance}
              cancellation={commissionCancellation}
              token={selfServiceToken}
              notes={commissionNotes}
              notesById={commissionNotesById}
            />
          </aside>
        </div>

        <HelpBox block={copy?.["objednavka.pomoc"]} email={orderEmail} phone={merchant.phone} />
      </div>
    </ResultPage>
  )
}
