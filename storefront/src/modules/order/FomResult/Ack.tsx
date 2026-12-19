import type { ReactNode } from "react"

import { Actions, Hero, Lead, ResultPage } from "./parts"

/**
 * Potvrzení bez detailu objednávky — doplatek z odkazu v e-mailu otevřený
 * bez přihlášení, nebo platební relace, kterou nejde přiřadit. Zaplacenému
 * nesmí vyskočit 404 („nevyšlo to" → zaplatí podruhé), proto nejdřív
 * potvrzení, detail až v e-mailu / účtu. Znění 1:1 z dosavadní stránky.
 */
export default function Ack({
  success,
  description,
  children,
}: {
  success: boolean
  description: ReactNode
  children?: ReactNode
}) {
  return (
    <ResultPage outcome="ok" lastLabel={success ? "Hotovo" : "Platba"} testId="payment-ack">
      <Hero
        title={success ? "Máme to." : "Platba"}
        mark={success ? { before: "platba", hl: "dorazila" } : undefined}
        stamp={{ small: "Platba", text: success ? "Objednávka je v pořádku" : "Zpracováváme" }}
      >
        {children}
        <Lead>{description}</Lead>
        <Actions primary={{ href: "/account/orders", label: "Moje objednávky" }} />
      </Hero>
    </ResultPage>
  )
}
