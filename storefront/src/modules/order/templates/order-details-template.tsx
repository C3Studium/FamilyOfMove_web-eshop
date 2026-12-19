"use client"

import { HttpTypes } from "@medusajs/types"
import React from "react"

import PremiumActionLink from "@modules/common/components/premium-action-link"
import Help from "@modules/order/components/help"
import CarrierDamageNotice from "@modules/order/components/carrier-damage"
import { isCarrierShippingMethod } from "@lib/util/carrier"
import RefundRequest from "@modules/order/components/refund-request"
import WithdrawalEntry, {
  withdrawalHref,
} from "@modules/order/components/withdrawal/entry"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import ContactEmailLink from "@modules/common/components/contact-email"
import type { OrderClaims } from "@lib/util/claims"
import type { OrderEditMode } from "@lib/data/order-edit"
import type { OrderTermsRef } from "@lib/legal/order-terms"
import { ORDER_ITEM_EDITING_ENABLED } from "@modules/order/components/order-edit/shared"
import Items from "@modules/order/components/items"
import OrderDetails from "@modules/order/components/order-details"
import OrderSummary from "@modules/order/components/order-summary"
import PaymentDetails from "@modules/order/components/payment-details"
import ShippingDetails from "@modules/order/components/shipping-details"
import CommissionList from "@modules/order/components/commission-list"
import type { CommissionNote } from "@lib/util/made-to-order"
import type {
  CommissionBalance,
  CommissionCancellation,
} from "@lib/data/made-to-order"
import {
  AccountPageReveal,
  AccountSectionReveal,
} from "@modules/account/components/account-page-reveal"
import s from "./styles/order-details.module.scss"
import { EditableText, TextSlot } from "@c3studium/valecms/texts"

type OrderDetailsTemplateProps = {
  order: HttpTypes.StoreOrder
  /** Vlákno zakázky. `null` = není zakázka → konverzace se nevykreslí. */
  commissionNotes?: CommissionNote[] | null
  /** Stav doplatku zakázky → panel „Doplatit", když něco zbývá. */
  commissionBalance?: CommissionBalance | null
  /**
   * Co by zrušení zakázky znamenalo teď (`/cancellation`). `undefined` →
   * panel si to dotáhne sám; `null` → zrušení se nenabídne.
   */
  commissionCancellation?: CommissionCancellation | null
  /** Vlákna per zakázka (Z-A) u objednávky s víc zakázkami; jinak `null`. */
  commissionNotesById?: Record<string, CommissionNote[]> | null
  /**
   * Podepsaný token pro reklamaci / vrácení (stejný formulář jako z e-mailu
   * a z potvrzení — druh + „co požadujete" + fotky). `null` → formulář se
   * nenabídne, jen odkaz na e-mail.
   */
  selfServiceToken?: string | null
  /** Stav žádostí + zda jde odstoupit (ze serveru, tímtéž tokenem). */
  claims?: OrderClaims | null
  /**
   * Odkaz na úpravu objednávky (`/order/:id/edit`) — jen když jde něco
   * upravit (`mode`) nebo dokončit čekající změnu (`pending`). `null` = nic.
   */
  edit?: { mode: OrderEditMode; pending: boolean } | null
  /** Stav objednávky ze serveru (`/progress`); null → překlad stavu Medusy. */
  statusLabel?: string | null
  /** Znění OP k objednávce (spočítá stránka ze serverového registru). */
  terms?: OrderTermsRef | null
}

const OrderDetailsTemplate: React.FC<OrderDetailsTemplateProps> = ({
  order,
  commissionNotes = null,
  commissionBalance = null,
  commissionCancellation,
  commissionNotesById = null,
  selfServiceToken = null,
  claims = null,
  edit = null,
  statusLabel = null,
  terms = null,
}) => {
  return (
    <AccountPageReveal
      className={s.accountOrderDetailsRoot}
      data-testid="order-details-page-wrapper"
    >
      <AccountSectionReveal className={s.accountOrderDetailsHeader}>
        <p>Objednávka #{order.display_id}</p>
        <div className={s.accountOrderDetailsHeading}>
          <h1>
            Detail
            <em>objednávky.</em>
          </h1>
          <PremiumActionLink
            href="/account/orders"
            text="Zpět na objednávky"
            className={s.accountOrderBackLink}
          />
        </div>
      </AccountSectionReveal>

      <AccountSectionReveal
        className={s.accountOrderDetailsIntro}
      >
        <OrderDetails order={order} showStatus statusLabel={statusLabel} terms={terms} />
      </AccountSectionReveal>

      <AccountSectionReveal
        className={s.accountOrderDetailsLayout}
      >
        {/* Údaje (doručení + platba) nahoře, teprve pak seznam kusů — stejné
            pořadí jako na potvrzení objednávky: co si zákazník kontroluje, je
            hned nahoře, seznam kusů je až pod tím k prohlédnutí. */}
        <div className={s.accountOrderDetailsMain}>
          <section className={s.accountOrderDetailsSection}>
            <span>01 · cesta</span>
            <ShippingDetails order={order} />
          </section>

          <section className={s.accountOrderDetailsSection}>
            <span>02 · úhrada</span>
            <PaymentDetails order={order} />
          </section>

          <section className={s.accountOrderDetailsSection}>
            <span>03 · výrobky</span>
            <h2>Co jste objednali</h2>
            <Items order={order} />
          </section>

          {/* Zakázky (audit § 0, Z-A): pro každou zakázku panel (stav podle
              e-mailu o zahájení výroby, smluvní záloha, PDF potvrzení, „Zrušit
              zakázku" Z4/Z5), její doplatek a konverzace s provozovnou; u víc
              zakázek souhrn nahoře. Jen u zakázky.
              14. 11. 2026: přesunuto z tmavého bočního sloupce sem — panely
              jsou kreslené pro světlý podklad a v tmavém sloupci byl jejich
              text skoro nečitelný (tmavý na tmavém). */}
          <CommissionList
            orderId={order.id}
            balance={commissionBalance}
            cancellation={commissionCancellation}
            token={selfServiceToken}
            notes={commissionNotes}
            notesById={commissionNotesById}
          />
        </div>

        <aside className={s.accountOrderDetailsAside}>
          <span>04 · souhrn</span>
          <OrderSummary order={order} />
          {/* Úprava objednávky — vlastní stránka (stejná jako z e-mailu); tady
              jen věta, co jde, a vstup. */}
          {edit && (
            <div className={s.accountOrderEdit}>
              <p>
                {edit.pending
                  ? <EditableText id="order.templates_7" />
                  : !ORDER_ITEM_EDITING_ENABLED
                    ? /* 12. 10. 2026, vývojář: zboží si zákazník sám neupravuje. */
                      <EditableText id="order.templates_8" />
                    : edit.mode === "swap_only"
                      ? <EditableText id="order.templates_9" />
                      : <EditableText id="order.templates_10" />}
              </p>
              <TextSlot ids={["order.templates_7", "order.templates_9", "order.templates_10"]} />
              <LocalizedClientLink
                className={s.accountOrderEditLink}
                href={`/order/${order.id}/edit`}
              >
                <span>{edit.pending ? "Dokončit úpravu" : "Upravit objednávku"}</span>
                <i aria-hidden="true">↗︎</i>
              </LocalizedClientLink>
            </div>
          )}
        </aside>
      </AccountSectionReveal>

      <AccountSectionReveal>
        {/* Reklamace / vrácení / odstoupení — TÝŽ formulář jako z e-mailu a z
            potvrzení (druh, u reklamace „co požadujete", popis, fotky), gating
            ze serveru. Když už žádost běží, komponenta místo formuláře ukáže
            její stav. Bez tokenu (nepovedlo se získat) jen odkážeme na e-mail. */}
        <section
          className={`${s.accountOrderDetailsSection} ${s.accountOrderDetailsClaims}`}
        >
          <span><EditableText id="order.templates_6" /></span>
          {selfServiceToken && claims ? (
            <>
              {/* § 1830a OZ — tlačítko „Odstoupit od smlouvy" po celou lhůtu
                  (od objednání do 14 dnů po převzetí), jinak vysvětlení proč
                  ne. Vlastní dvoustupňová stránka; formulář reklamace pod tím
                  zůstává beze změny. */}
              <WithdrawalEntry
                orderId={order.id}
                token={selfServiceToken}
                claims={claims}
              />
              {/* Formulář reklamace je dlouhý a u objednávky, kde je všechno
                  v pořádku, jen straší (14. 11. 2026). Bez běžící žádosti je
                  sbalený pod jedno tlačítko; běžící žádost se ukazuje hned. */}
              {claims.requests.length > 0 ? (
                <RefundRequest
                  orderId={order.id}
                  token={selfServiceToken}
                  claims={claims}
                  currencyCode={order.currency_code}
                  withdrawalElsewhere
                />
              ) : (
                <details className={s.accountOrderClaimsToggle}>
                  <summary>Nahlásit problém s objednávkou (reklamace, vrácení zboží)</summary>
                  <RefundRequest
                    orderId={order.id}
                    token={selfServiceToken}
                    claims={claims}
                    currencyCode={order.currency_code}
                    withdrawalElsewhere
                  />
                </details>
              )}
              {claims.requests.length > 0 && (
                <LocalizedClientLink
                  className={s.accountOrderClaimsLink}
                  href={`/order/${order.id}/claims?token=${encodeURIComponent(selfServiceToken)}`}
                >
                  Všechny žádosti k objednávce
                </LocalizedClientLink>
              )}
            </>
          ) : (
            <p className={s.accountOrderClaimsFallback}>
              Od smlouvy můžete odstoupit{" "}
              {/* Stránka si za přihlášeného vlastníka token vyzvedne sama. */}
              <LocalizedClientLink href={withdrawalHref(order.id)}>
                online tady
              </LocalizedClientLink>
              . Reklamaci nebo vrácení podáte z odkazu v e-mailu s potvrzením
              objednávky, nebo nám napište na{" "}
              <ContactEmailLink role="objednavky" />
              .
            </p>
          )}
        </section>
      </AccountSectionReveal>

      <AccountSectionReveal>
        <CarrierDamageNotice
          orderNumber={order.display_id}
          isCarrierDelivery={isCarrierShippingMethod(order as any)}
          stage="delivered"
        />

        <Help />
      </AccountSectionReveal>
    </AccountPageReveal>
  )
}

export default OrderDetailsTemplate
