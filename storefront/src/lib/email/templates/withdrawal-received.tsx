import {
  brand,
  EmailH1,
  EmailLayout,
  Eyebrow,
  Greeting,
  MultiLine,
  P,
  Signature,
} from "../components/email-ui"
import { useCopy } from "../components/email-i18n"
import type { Localized } from "../shared/email-locale"

/**
 * „Oznámení o odstoupení přijato" — potvrzení z veřejného formuláře na stránce
 * Odstoupení od smlouvy (§ 1830a OZ, právní brief D1/D3, 29. 11. 2026) pro
 * zákazníka bez účtu i bez odkazu z e-mailu, když údaje nejdou automaticky
 * spárovat s objednávkou (jinak jde běžné potvrzení `refund-request`).
 *
 * Zákon chce potvrdit přijetí bez zbytečného odkladu na trvalém nosiči,
 * s obsahem oznámení a datem a časem odeslání. Opakuje proto přesně to, co
 * zákazník vyplnil — adresa není ověřená, takže bez odkazů a bez dalšího obsahu.
 */
export interface WithdrawalReceivedEmailProps {
  customerName?: string | null
  orderNumber?: string | null
  email?: string | null
  note?: string | null
  /** „29. 11. 2026 v 14:32" — okamžik přijetí na serveru (Praha). */
  submittedAt?: string | null
}

export const COPY: Localized<{
  preview: string
  eyebrow: string
  title: string
  accent: string
  intro: string
  content: string
  name: string
  order: string
  email: string
  note: string
  submitted: string
  statement: string
  next: string
  closing: string
}> = {
  cs: {
    preview: "Vaše oznámení o odstoupení od smlouvy jsme přijali.",
    eyebrow: "Odstoupení od smlouvy · Oznámení přijato",
    title: "Oznámení",
    accent: "přijato.",
    intro:
      "potvrzujeme, že jsme přijali vaše oznámení o odstoupení od smlouvy. Níže je jeho obsah a okamžik, kdy k nám dorazilo.",
    content: "Obsah oznámení",
    name: "Jméno",
    order: "Číslo objednávky",
    email: "E-mail",
    note: "Poznámka",
    submitted: "Přijato",
    statement: "Oznamuji, že tímto odstupuji od smlouvy.",
    next: "Oznámení teď spárujeme s vaší objednávkou a ozveme se vám s dalším postupem — kam zboží poslat a jak vám vrátíme peníze.",
    closing: "S pozdravem,",
  },
  sk: {
    preview: "Vaše oznámenie o odstúpení od zmluvy sme prijali.",
    eyebrow: "Odstúpenie od zmluvy · Oznámenie prijaté",
    title: "Oznámenie",
    accent: "prijaté.",
    intro:
      "potvrdzujem, že sme prijali vaše oznámenie o odstúpení od zmluvy. Nižšie je jeho obsah a okamih, keď k nám dorazilo.",
    content: "Obsah oznámenia",
    name: "Meno",
    order: "Číslo objednávky",
    email: "E-mail",
    note: "Poznámka",
    submitted: "Prijaté",
    statement: "Oznamujem, že týmto odstupujem od zmluvy.",
    next: "Oznámenie teraz spárujeme s vašou objednávkou a ozveme sa vám s ďalším postupom — kam tovar poslať a ako vám vrátime peniaze.",
    closing: "S pozdravom,",
  },
  pl: {
    preview: "Otrzymaliśmy Państwa oświadczenie o odstąpieniu od umowy.",
    eyebrow: "Odstąpienie od umowy · Oświadczenie przyjęte",
    title: "Oświadczenie",
    accent: "przyjęte.",
    intro:
      "potwierdzam, że otrzymaliśmy Państwa oświadczenie o odstąpieniu od umowy. Poniżej jego treść i moment, w którym do nas dotarło.",
    content: "Treść oświadczenia",
    name: "Imię i nazwisko",
    order: "Numer zamówienia",
    email: "E-mail",
    note: "Uwaga",
    submitted: "Otrzymano",
    statement: "Niniejszym odstępuję od umowy.",
    next: "Teraz przypiszemy oświadczenie do Państwa zamówienia i odezwiemy się z dalszymi krokami — dokąd odesłać towar i jak zwrócimy pieniądze.",
    closing: "Z pozdrowieniami,",
  },
  de: {
    preview: "Wir haben Ihre Widerrufserklärung erhalten.",
    eyebrow: "Widerruf · Erklärung erhalten",
    title: "Erklärung",
    accent: "erhalten.",
    intro:
      "hiermit bestätige ich, dass wir Ihre Widerrufserklärung erhalten haben. Unten finden Sie ihren Inhalt und den Zeitpunkt, zu dem sie bei uns eingegangen ist.",
    content: "Inhalt der Erklärung",
    name: "Name",
    order: "Bestellnummer",
    email: "E-Mail",
    note: "Anmerkung",
    submitted: "Eingegangen",
    statement: "Hiermit widerrufe ich den Vertrag.",
    next: "Wir ordnen die Erklärung jetzt Ihrer Bestellung zu und melden uns mit dem weiteren Vorgehen — wohin Sie die Ware schicken und wie wir Ihnen das Geld erstatten.",
    closing: "Mit freundlichen Grüßen,",
  },
  en: {
    preview: "We have received your notice of withdrawal from the contract.",
    eyebrow: "Withdrawal · Notice received",
    title: "Notice",
    accent: "received.",
    intro:
      "I confirm that we have received your notice of withdrawal from the contract. Below are its content and the moment it reached us.",
    content: "Content of the notice",
    name: "Name",
    order: "Order number",
    email: "E-mail",
    note: "Note",
    submitted: "Received",
    statement: "I hereby withdraw from the contract.",
    next: "We will now match the notice to your order and get back to you with the next steps — where to send the goods and how we will refund you.",
    closing: "Kind regards,",
  },
}

function Row({ label, value }: { label: string; value?: string | null }) {
  if (!value?.trim()) return null
  return (
    <P style={{ margin: "0 0 6px" }}>
      <span style={{ color: brand.muted }}>{label}: </span>
      <span style={{ color: brand.ink }}>
        <MultiLine value={value} />
      </span>
    </P>
  )
}

function WithdrawalReceivedEmailComponent(props: WithdrawalReceivedEmailProps) {
  const t = useCopy(COPY)
  return (
    <EmailLayout preview={t.preview}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={props.customerName} />
      <P>{t.intro}</P>

      <Eyebrow style={{ margin: "28px 0 10px" }}>{t.content}</Eyebrow>
      <P style={{ color: brand.ink }}>{t.statement}</P>
      <Row label={t.name} value={props.customerName} />
      <Row label={t.order} value={props.orderNumber} />
      <Row label={t.email} value={props.email} />
      <Row label={t.note} value={props.note} />
      <Row label={t.submitted} value={props.submittedAt} />

      <P style={{ marginTop: 24 }}>{t.next}</P>
      <Signature closing={t.closing} />
    </EmailLayout>
  )
}

export const WithdrawalReceivedEmail = (props: WithdrawalReceivedEmailProps) => (
  <WithdrawalReceivedEmailComponent {...props} />
)

const mock: WithdrawalReceivedEmailProps = {
  customerName: "Jana Nováková",
  orderNumber: "1234",
  email: "jana@example.cz",
  note: "Odstupuji jen od mikiny, tričko si nechám.",
  submittedAt: "29. 11. 2026 v 14:32",
}

export default () => <WithdrawalReceivedEmailComponent {...mock} />
