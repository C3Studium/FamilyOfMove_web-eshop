import { SessionReturn } from "@modules/order/FomResult"

type Props = {
  params: Promise<{ countryCode: string; sessionId: string }>
}

/** ComGate fallback návrat, když se doplatek ještě zpracovává. */
export default async function PaymentPendingFallback({ params }: Props) {
  const { countryCode, sessionId } = await params
  return (
    <SessionReturn
      countryCode={countryCode}
      sessionId={sessionId}
      outcome="ceka"
    />
  )
}
