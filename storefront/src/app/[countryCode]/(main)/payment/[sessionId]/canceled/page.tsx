import { SessionReturn } from "@modules/order/FomResult"

type Props = {
  params: Promise<{ countryCode: string; sessionId: string }>
}

/** ComGate fallback návrat po zrušeném doplatku. */
export default async function PaymentCanceledFallback({ params }: Props) {
  const { countryCode, sessionId } = await params
  return (
    <SessionReturn
      countryCode={countryCode}
      sessionId={sessionId}
      outcome="zruseno"
    />
  )
}
