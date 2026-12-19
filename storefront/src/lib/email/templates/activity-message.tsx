import {
  ButtonRow,
  EmailButton,
  EmailH1,
  EmailLayout,
  EmailSenderContext,
  Eyebrow,
  Greeting,
  LedgerEnd,
  LedgerRow,
  P,
  Signature,
  type EmailSender,
} from "../components/email-ui"

/**
 * Zpráva rodičům z Aktivit (přihlášky, platby, tréninky, tábory). Text skládá
 * backend z textů ve Studiu (`backend/src/activities/emails.rs`); odesílatel je
 * spolek z nastavení aktivit, ne prodávající e-shopu. Jen česky.
 */
interface ActivityMessageEmailProps {
  customerName?: string
  title?: string
  when?: string
  place?: string
  /** Konce řádků se zachovají. */
  message?: string
  accountLink?: string
  sender?: EmailSender | null
}

const CLUB: EmailSender = {
  name: "Family of move, z.s.",
  ico: "06262112",
  address: "Otavská 1072/2, 397 01 Písek",
  email: "info@familyofmove.cz",
  phone: "+420 737 602 195",
}

export const ActivityMessageEmail = ({
  customerName = "",
  title = "",
  when = "",
  place = "",
  message = "",
  accountLink = "",
  sender,
}: ActivityMessageEmailProps) => {
  const club = sender?.name && sender.email ? sender : CLUB
  const heading = title || "Zpráva z Family of Move"
  return (
    <EmailSenderContext.Provider value={club}>
      <EmailLayout preview={[heading, when].filter(Boolean).join(" — ")}>
        <Eyebrow>Aktivity</Eyebrow>
        <EmailH1>{heading}</EmailH1>

        <Greeting name={customerName} />
        <P>{message}</P>

        {when || place ? (
          <>
            {when ? <LedgerRow label="Kdy" value={when} /> : null}
            {place ? <LedgerRow label="Kde" value={place} /> : null}
            <LedgerEnd />
          </>
        ) : null}

        <P small>Potřebujete se ozvat? Stačí odpovědět na tento e-mail.</P>

        {accountLink ? (
          <ButtonRow>
            <EmailButton href={accountLink}>Otevřít účet</EmailButton>
          </ButtonRow>
        ) : null}

        <Signature />
      </EmailLayout>
    </EmailSenderContext.Provider>
  )
}

export default () => (
  <ActivityMessageEmail
    customerName="Jana Nováková"
    title="Parkourový kroužek · Začátečníci"
    when="St 16:00"
    place="Písek · ZŠ E. Beneše"
    message="Přihláška PK-2026-0012 je potvrzená."
    accountLink="https://familyofmove.cz/cz/account"
  />
)
