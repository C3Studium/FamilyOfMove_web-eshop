import { redirect } from "next/navigation"

import { retrieveOrderIdByPaymentSession } from "@lib/data/made-to-order"
import { getTexty } from "@lib/data/texty"
import BalancePaymentNotice from "@modules/order/components/balance-payment-notice"

import Ack from "./Ack"

/**
 * Záložní návrat z ComGate po doplatku (`/payment/{session}/{confirmed|canceled|pending}`):
 * relace → objednávka → přesměrování na její potvrzení s `?platba=`. Když relaci
 * nejde přiřadit, potvrzení místo slepé uličky (platbu zapíše webhook / úloha).
 * Logika 1:1 z `payment-session-return`.
 */
export default async function SessionReturn({
  countryCode,
  sessionId,
  outcome,
}: {
  countryCode: string
  sessionId: string
  outcome: "paid" | "zruseno" | "ceka"
}) {
  const texty = await getTexty()
  const orderId = await retrieveOrderIdByPaymentSession(sessionId)

  if (orderId) {
    redirect(`/${countryCode}/order/${orderId}/confirmed?platba=${outcome}`)
  }

  return (
    <Ack success={outcome === "paid"} description={texty["objednavka.podrobnosti_email"]}>
      <BalancePaymentNotice outcome={outcome} inline />
    </Ack>
  )
}
