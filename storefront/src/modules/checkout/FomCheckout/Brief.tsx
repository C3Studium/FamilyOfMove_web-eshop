"use client"

import { usePathname, useRouter } from "next/navigation"

import { useTexty } from "@lib/context/texty"
import { isMadeToOrderLine } from "@lib/util/commission"
import { commissionPieceFilled, commissionPiecesOf } from "@lib/util/made-to-order"
import CheckoutCommissionBriefs from "@modules/checkout/components/commission-briefs"

import { StepHead, useStepAction } from "./ui"
import f from "./form.module.scss"
import s from "./style.module.scss"

/**
 * Zadání zakázky — zastávka mezi doručením a platbou, jen se zakázkou
 * v košíku (`?step=brief`). Bez zadání u každého kusu pokladna k platbě
 * nepustí (stará pokladna, `brief-step`). Samotný formulář zadání (text
 * a fotky, průběžné ukládání na položku) je sdílená komponenta
 * `commission-briefs`; tady je jen rám kroku FoM.
 */
export default function BriefStep({ cart }: { cart: any }) {
  const texty = useTexty()
  const router = useRouter()
  const pathname = usePathname()

  /* Hotovo se čte ze serverového košíku, po kusech (ne po řádku). */
  const hotovo = ((cart?.items ?? []) as any[])
    .filter(isMadeToOrderLine)
    .every((item) => commissionPiecesOf(item).every(commissionPieceFilled))

  useStepAction({
    label: "Pokračovat na platbu",
    onAction: () => router.push(`${pathname}?step=payment`, { scroll: false }),
    disabled: !hotovo,
    testId: "checkout-brief-continue",
  })

  return (
    <section className={s.step} aria-labelledby="fom-step-zadani">
      <StepHead num="03" title="Zadání zakázky" titleId="fom-step-zadani" lead="Co si představuješ?">
        {texty["zakazka.brief_uvod"]}
      </StepHead>

      <div className={f.brief}>
        <CheckoutCommissionBriefs cart={cart} />
      </div>

      {!hotovo ? (
        <p className={f.notice} aria-live="polite">
          Vyplňte prosím zadání u každého kusu. Stačí pár vět, nebo fotka.
        </p>
      ) : null}
    </section>
  )
}
