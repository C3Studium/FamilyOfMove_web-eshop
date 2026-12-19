import { getOrderClaims } from "@lib/data/claims"
import { getOrderAccessToken } from "@lib/data/orders"
import { getGuestRefundContext } from "@lib/data/guest-refund"
import { retrieveCustomer } from "@lib/data/customer"
import { getContactEmails } from "@lib/data/site-copy"
import { listCommissionNotes } from "@lib/data/made-to-order"
import { findOpenClaim } from "@lib/util/claims"
import RefundRequest from "@modules/order/components/refund-request"
import CommissionConversation from "@modules/order/components/commission-conversation"
import OrderStateShell from "@modules/order/components/order-state-shell"
import { Metadata } from "next"
import { redirect } from "next/navigation"

/** Věty z Texty obchodu, které jsou vidět jen v některém stavu. */
const VETY = [
  "objednavka.poskozeny_obal",
] as const

type Props = {
  params: Promise<{ id: string; countryCode: string }>
  searchParams: Promise<{ token?: string; kind?: string }>
}

export const metadata: Metadata = {
  title: "Reklamace, vrácení nebo odstoupení",
  description: "Reklamace zboží, vrácení nebo odstoupení od smlouvy.",
}

/**
 * Reklamace / vrácení / odstoupení od smlouvy k jedné objednávce — z e-mailu,
 * z potvrzení i z účtu, bez přihlášení, autorizováno podepsaným tokenem
 * (`?token=`). Neplatný token = slušné vysvětlení, ne 404.
 *
 * Co jde podat, říká SERVER (`GET /store/orders/:id/claims`): zakázka §1837,
 * lhůta 14 dnů, otevřená žádost. Formulář jen zamkne volbu a ukáže důvod.
 *
 * Odstoupení od smlouvy má od 14. 10. 2026 vlastní dvoustupňovou stránku
 * (`/order/:id/odstoupeni`, § 1830a OZ) — starší odkazy `?kind=odstoupeni`
 * („Zrušit objednávku" z dřívějších e-mailů) se na ni přesměrují.
 */
export default async function OrderRefundPage(props: Props) {
  const [params, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ])
  /* Přihlášený vlastník nepotřebuje odkaz z e-mailu (14. 11. 2026) — dřív
     dostal „Odkaz nejde otevřít". Stejně jako odstoupeni/page.tsx. */
  const token =
    searchParams.token || (await getOrderAccessToken(params.id).catch(() => null)) || undefined
  if (token && searchParams.kind === "odstoupeni") {
    redirect(
      `/${params.countryCode}/order/${params.id}/odstoupeni?token=${encodeURIComponent(token)}`
    )
  }
  const [claims, context] = token
    ? await Promise.all([
        getOrderClaims(params.id, token),
        // Jen kvůli číslu objednávky a měně v hlavičce; gating je z `claims`.
        getGuestRefundContext(params.id, token),
      ])
    : [null, null]
  // `null` = není zakázka → konverzace se nevykreslí. Čte přes publishable key,
  // takže funguje i hostovi z e-mailu (bez přihlášení).
  const commissionNotes = await listCommissionNotes(params.id)
  // „Moje objednávky" nabídneme JEN přihlášenému — host žádný výpis objednávek
  // nemá (odkaz by vedl na přihlášení). `null` = host.
  const customer = await retrieveCustomer().catch(() => null)
  // Hlášky k objednávce vedou na e-mail pro objednávky a zakázky (Studio,
  // `global.kontakty`), ne na obecné dotazy.
  const { objednavky: orderEmail } = await getContactEmails()
  const myOrdersAction = customer
    ? { href: "/account/orders", label: "Moje objednávky" }
    : undefined

  if (!token || !claims) {
    // Token prošel (legacy kontext se načetl), jen stav žádostí ne → není to
    // neplatný odkaz, ale výpadek; říct to tak, ať člověk nehledá nový e-mail.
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
            ? `Stav reklamací se nám teď nepodařilo načíst. Zkuste to prosím za chvíli znovu, nebo nám napište na ${orderEmail}.`
            : `Odkaz je neplatný nebo vypršel. Otevřete prosím ten z posledního e-mailu, nebo nám napište na ${orderEmail}.`
        }
        status="pending"
        primary={myOrdersAction}
      />
    )
  }

  const openClaim = findOpenClaim(claims)
  const kicker = context
    ? `Objednávka #${context.order_display_id}`
    : "Reklamace a vrácení"

  return (
    <OrderStateShell
      texts={VETY}
      eyebrow="Objednávka · reklamace"
      kicker={kicker}
      title={openClaim ? "Vaše žádost běží." : "Reklamace, vrácení nebo odstoupení."}
      description={
        openClaim
          ? "Tady vidíte, v jaké fázi žádost je. Jakmile rozhodneme nebo k nám dorazí zboží, dáme vám vědět e-mailem."
          : "Vyberte, co chcete řešit, a odešlete — u vrácení stačí vybrat kusy, u reklamace popište vadu. Potvrzení s datem a časem uplatnění a protokolem přijde e-mailem."
      }
      status="pending"
      primary={myOrdersAction}
      secondary={
        claims.requests.length
          ? {
              href: `/order/${params.id}/claims?token=${encodeURIComponent(token)}`,
              label: "Stav žádostí",
            }
          : undefined
      }
    >
      <RefundRequest
        orderId={params.id}
        token={token}
        claims={claims}
        initialKind={searchParams.kind}
        currencyCode={context?.currency_code}
      />
      {commissionNotes && (
        <CommissionConversation orderId={params.id} notes={commissionNotes} />
      )}
    </OrderStateShell>
  )
}
