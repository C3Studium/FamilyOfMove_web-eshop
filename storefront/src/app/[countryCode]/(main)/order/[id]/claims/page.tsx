import { getOrderClaims } from "@lib/data/claims"
import { getOrderAccessToken } from "@lib/data/orders"
import { getGuestRefundContext } from "@lib/data/guest-refund"
import { retrieveCustomer } from "@lib/data/customer"
import { getContactEmails } from "@lib/data/site-copy"
import { findOpenClaim, hasOpenClaim, orderCancelled } from "@lib/util/claims"
import ClaimStatus from "@modules/order/components/claim-status"
import OrderStateShell from "@modules/order/components/order-state-shell"
import { Metadata } from "next"

/** Věty z Texty obchodu, které jsou vidět jen v některém stavu. */
const VETY = [
  "objednavka.prevzeti_obal",
  "objednavka.prevzeti_stav",
  "order.carrier_damage_2",
  "order.claim_status_8",
] as const

type Props = {
  params: Promise<{ id: string; countryCode: string }>
  searchParams: Promise<{ token?: string }>
}

export const metadata: Metadata = {
  title: "Stav reklamace a vrácení",
  description: "V jaké fázi je vaše reklamace, vrácení nebo odstoupení od smlouvy.",
}

/**
 * Stav žádostí (reklamace / vrácení / odstoupení) k jedné objednávce — z
 * e-mailu i z potvrzení, bez přihlášení, autorizováno podepsaným tokenem
 * (`?token=`). Časová osa ke každé žádosti, protokol, adresa a pokyny pro
 * vrácení, číslo zásilky. Neplatný token = slušné vysvětlení, ne 404.
 */
export default async function OrderClaimsPage(props: Props) {
  const [params, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ])
  /* Přihlášený vlastník nepotřebuje odkaz z e-mailu (14. 11. 2026) — dřív
     dostal „Odkaz nejde otevřít". Stejně jako odstoupeni/page.tsx. */
  const token =
    searchParams.token || (await getOrderAccessToken(params.id).catch(() => null)) || undefined
  const [claims, context] = token
    ? await Promise.all([
        getOrderClaims(params.id, token),
        getGuestRefundContext(params.id, token),
      ])
    : [null, null]
  const customer = await retrieveCustomer().catch(() => null)
  // Hlášky k objednávce vedou na e-mail pro objednávky a zakázky (Studio,
  // `global.kontakty`), ne na obecné dotazy.
  const { objednavky: orderEmail } = await getContactEmails()
  const myOrdersAction = customer
    ? { href: "/account/orders", label: "Moje objednávky" }
    : undefined

  if (!token || !claims) {
    // Token prošel (legacy kontext se načetl), jen stav žádostí ne → výpadek,
    // ne neplatný odkaz.
    const tokenOk = Boolean(token && context)
    return (
      <OrderStateShell
        texts={VETY}
        eyebrow="Objednávka · reklamace"
        kicker={
          tokenOk && context
            ? `Objednávka #${context.order_display_id}`
            : "Reklamace a vrácení"
        }
        title={tokenOk ? "Teď to nejde načíst." : "Odkaz nejde otevřít."}
        description={
          tokenOk
            ? `Stav žádostí se nám teď nepodařilo načíst. Zkuste to prosím za chvíli znovu, nebo nám napište na ${orderEmail}.`
            : `Odkaz je neplatný nebo vypršel. Otevřete prosím ten z posledního e-mailu, nebo nám napište na ${orderEmail}.`
        }
        status="pending"
        primary={myOrdersAction}
      />
    )
  }

  const count = claims.requests.length
  // Stav stránky: běží cokoli (i vrácení rozdílu po úpravě); „Podat další"
  // jen bez žádosti, která podání blokuje (stejné pravidlo jako server).
  const openClaim = hasOpenClaim(claims)
  const blockingClaim = findOpenClaim(claims)
  // Vyřízení zrušením objednávky (§12.5, auto-zrušení §13.1): jiná věta a
  // žádné „podat další" — k zrušené objednávce už není co podávat.
  const cancelled = orderCancelled(claims)
  const kicker = context
    ? `Objednávka #${context.order_display_id}`
    : "Reklamace a vrácení"

  return (
    <OrderStateShell
      texts={VETY}
      eyebrow="Objednávka · reklamace"
      kicker={kicker}
      title={count > 1 ? "Stav vašich žádostí." : "Stav vaší žádosti."}
      description={
        count === 0
          ? "K této objednávce zatím žádnou reklamaci ani vrácení nemáme."
          : openClaim
            ? "Každý krok, který se stane, tu uvidíte — a zároveň vám přijde e-mail. Peníze vracíme až po rozhodnutí, u vrácení zboží zpravidla po jeho přijetí."
            : cancelled
              ? `Objednávka je zrušená — potvrzení máte v e-mailu. Kdybyste cokoli potřebovali, napište nám na ${orderEmail}.`
              : "Všechny žádosti k této objednávce jsou uzavřené. Kdyby se objevilo něco dalšího, podejte novou."
      }
      status={openClaim ? "pending" : "success"}
      primary={myOrdersAction}
      // Další žádost až po uzavření té předchozí (server povolí jen jednu
      // otevřenou) a jen u objednávky, která ještě existuje. Prázdný výpis má
      // vlastní tlačítko přímo ve výpisu.
      secondary={
        count > 0 && !blockingClaim && !cancelled
          ? {
              href: `/order/${params.id}/refund?token=${encodeURIComponent(token)}`,
              label: "Podat další žádost",
            }
          : undefined
      }
    >
      <ClaimStatus
        orderId={params.id}
        token={token}
        claims={claims}
        currencyCode={context?.currency_code}
      />
    </OrderStateShell>
  )
}
