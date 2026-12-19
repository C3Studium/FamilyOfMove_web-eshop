import {
  ButtonRow,
  EmailButton,
  EmailH1,
  EmailLayout,
  Eyebrow,
  Greeting,
  P,
  Signature,
} from "../components/email-ui"
import { useCopy } from "../components/email-i18n"
import type { Localized } from "../shared/email-locale"

/**
 * Upozornění před zrušením nepoužívaného účtu (Zásady ochrany osobních údajů:
 * „účet nepoužívaný 3 roky můžeme po upozornění zrušit"; právní brief F2).
 * Job `privacy-retention` ho pošle a po 30 dnech účet zruší, pokud se zákazník
 * mezitím do účtu nepodívá nebo nenakoupí.
 */
export interface AccountInactiveEmailProps {
  customerName?: string | null
  /** „29. 12. 2026" — den, po kterém se účet zruší. */
  deletionDate?: string | null
  accountLink?: string | null
}

export const COPY: Localized<{
  preview: string
  eyebrow: string
  title: string
  accent: string
  intro: string
  keep: string
  button: string
  orders: string
  closing: string
}> = {
  cs: {
    preview: "Váš účet tři roky nikdo nepoužil — chcete si ho nechat?",
    eyebrow: "Váš účet · Upozornění",
    title: "Účet",
    accent: "zrušíme.",
    intro:
      "váš zákaznický účet v Family of Move jste tři roky nepoužili. Údaje, které nepotřebujeme, zbytečně neuchováváme, proto účet zrušíme",
    keep: "Chcete si ho nechat? Stačí se do něj do té doby přihlásit — tím upozornění padá.",
    button: "Přihlásit se do účtu",
    orders: "Doklady k dřívějším objednávkám uchováváme dál, jak nám ukládá zákon.",
    closing: "S pozdravem,",
  },
  sk: {
    preview: "Váš účet tri roky nikto nepoužil — chcete si ho ponechať?",
    eyebrow: "Váš účet · Upozornenie",
    title: "Účet",
    accent: "zrušíme.",
    intro:
      "váš zákaznícky účet v Family of Move ste tri roky nepoužili. Údaje, ktoré nepotrebujeme, zbytočne neuchovávame, preto účet zrušíme",
    keep: "Chcete si ho ponechať? Stačí sa doň dovtedy prihlásiť — tým upozornenie padá.",
    button: "Prihlásiť sa do účtu",
    orders: "Doklady k skorším objednávkam uchovávame ďalej, ako nám ukladá zákon.",
    closing: "S pozdravom,",
  },
  pl: {
    preview: "Państwa konto nie było używane od trzech lat — chcą je Państwo zachować?",
    eyebrow: "Państwa konto · Powiadomienie",
    title: "Konto",
    accent: "usuniemy.",
    intro:
      "Państwa konto klienta w Family of Move nie było używane od trzech lat. Nie przechowujemy niepotrzebnych danych, dlatego konto usuniemy",
    keep: "Chcą je Państwo zachować? Wystarczy do tego czasu się zalogować — powiadomienie wtedy przestaje obowiązywać.",
    button: "Zaloguj się",
    orders: "Dokumenty do wcześniejszych zamówień przechowujemy nadal, zgodnie z przepisami.",
    closing: "Z pozdrowieniami,",
  },
  de: {
    preview: "Ihr Konto wurde drei Jahre nicht genutzt — möchten Sie es behalten?",
    eyebrow: "Ihr Konto · Hinweis",
    title: "Konto",
    accent: "wird gelöscht.",
    intro:
      "Ihr Kundenkonto bei Family of Move wurde drei Jahre nicht genutzt. Daten, die wir nicht brauchen, bewahren wir nicht auf, deshalb löschen wir das Konto",
    keep: "Möchten Sie es behalten? Melden Sie sich bis dahin einfach an — damit ist der Hinweis erledigt.",
    button: "Anmelden",
    orders: "Belege zu früheren Bestellungen bewahren wir weiterhin auf, wie es das Gesetz verlangt.",
    closing: "Mit freundlichen Grüßen,",
  },
  en: {
    preview: "Your account has not been used for three years — do you want to keep it?",
    eyebrow: "Your account · Notice",
    title: "Account",
    accent: "to be closed.",
    intro:
      "your customer account at Family of Move has not been used for three years. We do not keep data we no longer need, so we will close the account",
    keep: "Want to keep it? Just sign in before then — that cancels this notice.",
    button: "Sign in",
    orders: "Documents for earlier orders are kept as the law requires.",
    closing: "Kind regards,",
  },
}

function AccountInactiveEmailComponent({ customerName, deletionDate, accountLink }: AccountInactiveEmailProps) {
  const t = useCopy(COPY)
  return (
    <EmailLayout preview={t.preview}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>
      <Greeting name={customerName} />
      <P>
        {t.intro}
        {deletionDate ? ` ${deletionDate}` : ""}.
      </P>
      <P>{t.keep}</P>
      {accountLink ? (
        <ButtonRow>
          <EmailButton href={accountLink}>{t.button}</EmailButton>
        </ButtonRow>
      ) : null}
      <P small>{t.orders}</P>
      <Signature closing={t.closing} />
    </EmailLayout>
  )
}

export const AccountInactiveEmail = (props: AccountInactiveEmailProps) => <AccountInactiveEmailComponent {...props} />

export default () => (
  <AccountInactiveEmailComponent customerName="Jana" deletionDate="29. 12. 2029" accountLink="https://familyofmove.cz/cz/account" />
)
