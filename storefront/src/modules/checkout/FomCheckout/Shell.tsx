"use client"

import type { HttpTypes } from "@medusajs/types"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useEffect, useRef } from "react"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import type { ProductionPaymentMode } from "@lib/util/made-to-order"
import { convertToLocale } from "@lib/util/money"
import type { CopyBlock } from "@lib/util/site-copy"
import FomSteps, { FOM_STEPS, type FomStep } from "@modules/checkout/FomSteps"
import LocalizedClientLink from "@modules/common/components/localized-client-link"

import BriefStep from "./Brief"
import ContactStep from "./Contact"
import DeliveryStep from "./Delivery"
import PaymentStep from "./Payment"
import ReviewStep, { ORDER_BLOCK_ID } from "./Review"
import { backOf, FOM_STEP_OF, resolveStep, STEP_LINKS } from "./steps"
import Summary from "./Summary"
import type { CheckoutData } from "./types"
import { ActionButton, StepActionProvider } from "./ui"
import s from "./style.module.scss"

type Props = {
  cart: HttpTypes.StoreCart
  customer: HttpTypes.StoreCustomer | null
  countryCode: string
  productionMode: ProductionPaymentMode | null
  data: CheckoutData
  blocks: {
    kroky?: CopyBlock
    souhrn?: CopyBlock
  }
}

/**
 * Pokladna Family of Move (prototyp 06-kosik-a-pokladna, kroky 02–05).
 *
 * Jeden krok na obrazovce, pásek kroků nahoře, souhrn vpravo (na telefonu
 * pod formulářem) a spodní lišta s celkem a hlavním tlačítkem. Krok drží
 * adresa (`?step=`) jako ve staré pokladně — viz `steps.ts`.
 */
export default function CheckoutShell({ cart, customer, countryCode, productionMode, data, blocks }: Props) {
  useEditRerender()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const resolved = resolveStep(searchParams.get("step"), cart.items)
  const step = resolved === "note" ? "payment" : resolved
  const current: FomStep = FOM_STEP_OF[step]

  /* Stará samostatná poznámka (`?step=note`) → platba; poznámka je v Souhrnu. */
  useEffect(() => {
    if (resolved !== "note") return
    const params = new URLSearchParams(searchParams)
    params.set("step", "payment")
    router.replace(`${pathname}?${params.toString()}`, { scroll: false })
  }, [resolved, pathname, router, searchParams])

  /* Nový krok = nová obrazovka: zpátky nahoru (prototyp), ne při prvním načtení. */
  const topRef = useRef<HTMLDivElement>(null)
  const firstStep = useRef(true)
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false
      return
    }
    if (!topRef.current) return
    if (topRef.current.getBoundingClientRect().top < 0) {
      scrollWithLenis(0, { immediate: true })
    }
  }, [step])

  const index = FOM_STEPS.findIndex((item) => item.key === current)
  const links = Object.fromEntries(
    FOM_STEPS.slice(0, index).map((item) => [item.key, STEP_LINKS[item.key]])
  ) as Partial<Record<FomStep, string>>
  const back = backOf(step, cart.items)

  return (
    <div className={s.cx} data-fom-page="pokladna" data-step={step} ref={topRef}>
      <StepActionProvider>
        <FomSteps current={current} links={links} />

        {data.vacationNotice && step !== "review" ? (
          <p className={s.vacation} role="status">
            {data.vacationNotice}
          </p>
        ) : null}

        <div className={s.grid2}>
          <div className={s.col}>
            <div key={step} className={s.stepIn}>
              {step === "address" && (
                <ContactStep
                  cart={cart}
                  customer={customer}
                  countryCode={countryCode}
                  companyPurchase={data.companyPurchase}
                  kroky={blocks.kroky}
                />
              )}
              {step === "delivery" && (
                <DeliveryStep
                  cart={cart}
                  options={data.shippingMethods}
                  restriction={data.restriction}
                  packetaApiKey={data.packetaApiKey}
                  packetaShippingMethodId={data.packetaShippingMethodId}
                  kroky={blocks.kroky}
                />
              )}
              {step === "brief" && <BriefStep cart={cart} />}
              {step === "payment" && (
                <PaymentStep
                  cart={cart}
                  paymentMethods={data.paymentMethods}
                  comgateMethods={data.comgateMethods}
                  hasPickupShipping={data.hasPickupShipping}
                  allowsDobirka={data.allowsDobirka}
                  dobirkaBlockedByPickupPoint={data.dobirkaBlockedByPickupPoint}
                  dobirkaPaused={data.dobirkaPaused}
                  dobirkaFeeCzk={data.dobirkaFeeCzk}
                  productionMode={productionMode}
                  kroky={blocks.kroky}
                />
              )}
              {step === "review" && (
                <ReviewStep
                  cart={cart}
                  countryCode={countryCode}
                  productionMode={productionMode}
                  vacationNotice={data.vacationNotice}
                  comgateMethods={data.comgateMethods}
                  leadTimes={data.leadTimes}
                  kroky={blocks.kroky}
                />
              )}
            </div>

            <div className={s.stepnav}>
              <LocalizedClientLink href={back.href} className={s.back}>
                ← {back.label}
              </LocalizedClientLink>
              <ActionButton primary className={s.navGo} />
            </div>
          </div>

          <aside className={s.side} aria-label="Souhrn objednávky">
            <Summary
              cart={cart}
              step={step}
              productionMode={productionMode}
              shippingFrom={data.shippingFrom}
              comgateMethods={data.comgateMethods}
              copy={blocks.souhrn}
            />
          </aside>
        </div>

        <MobileBar cart={cart} last={step === "review"} />
      </StepActionProvider>
    </div>
  )
}

/** Spodní lišta telefonu (`.mbar2`): celkem a hlavní tlačítko pod palcem. */
function MobileBar({ cart, last }: { cart: HttpTypes.StoreCart; last: boolean }) {
  return (
    <div className={s.mbar}>
      <div>
        <small>{cart.shipping_methods?.length ? "Celkem vč. dopravy" : "Celkem"}</small>
        <b>{convertToLocale({ amount: cart.total ?? 0, currency_code: cart.currency_code })}</b>
      </div>
      {last ? (
        /* Na Souhrnu lišta objednávku NEODESÍLÁ — sjede k souhlasům
           a k tlačítku „Objednávka zavazující k platbě" (§ 1826a OZ). */
        <ActionButton
          compact
          labelOverride="K objednání ↓"
          onOverride={() => {
            document.getElementById(ORDER_BLOCK_ID)?.scrollIntoView({ block: "center", behavior: "smooth" })
          }}
        />
      ) : (
        <ActionButton compact labelOverride="Pokračovat" />
      )}
    </div>
  )
}
