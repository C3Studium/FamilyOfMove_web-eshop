import {
  ButtonRow,
  CONTACT_PHONE,
  EmailButton,
  EmailH1,
  EmailLayout,
  Eyebrow,
  Greeting,
  LedgerEnd,
  LedgerRow,
  Note,
  P,
  Signature,
} from "../components/email-ui"
import { csOnly, fill, useCopy } from "../components/email-i18n"

/**
 * The three-days-before reminder — one per reservation, ever. Everything the
 * participant needs at the door: kde, kdy, kolik jich přijde, co s sebou
 * (the term's note, when the owner filled one) and, for pay-on-site
 * bookings, how much to bring. The button is the signed reservation link.
 */

interface CourseReminderEmailProps {
  customerName?: string
  courseTitle?: string
  /** Already formatted in Europe/Prague — templates do no timezone math. */
  courseDate?: string
  courseLocation?: string
  /** "3 hodiny" or "" when the term has no duration. */
  courseDuration?: string
  partySize?: number
  /** The term's note — „co s sebou" and similar. Empty when not filled. */
  courseNote?: string
  /** Formatted amount to bring for pay-on-site bookings, "" when paid. */
  payOnSiteAmount?: string
  /** Signed link to the reservation page. */
  reservationLink?: string
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  preview: "Už za pár dní: {kurz} — {termin}.",
  eyebrow: "Kurz · připomínka",
  title: "Váš kurz",
  accent: "už za pár dní.",
  intro: "jen připomínáme, že už za pár dní se potkáme na kurzu. Tady je všechno důležité na jednom místě:",
  courseLabel: "Kurz",
  whenLabel: "Kdy",
  placeLabel: "Kde",
  durationLabel: "Délka",
  personsLabel: "Počet osob",
  payOnSite: "Na místě zaplatíte",
  clothes: "Vezměte si pohodlné oblečení, kterému se může ušpinit — všechno ostatní bude u nás připravené.",
  payOnSiteHow: "Platit můžete na místě hotově nebo kartou.",
  cannotCome: "Kdyby vám do termínu cokoli vstoupilo, dejte nám prosím vědět co nejdřív — napište nám na eshop@familyofmove.cz nebo zavolejte na {telefon}.",
  viewReservation: "Zobrazit rezervaci",
  closing: "Těšíme se na vás,",
})

function CourseReminderEmailComponent({
  customerName = "Vážený zákazníku",
  courseTitle = "Parkour workshop pro dospělé",
  courseDate = "sobota 12. 9. 2026 10:00",
  courseLocation = "Písek",
  courseDuration = "",
  partySize = 1,
  courseNote = "",
  payOnSiteAmount = "",
  reservationLink = "",
}: CourseReminderEmailProps) {
  const t = useCopy(COPY)
  return (
    <EmailLayout preview={fill(t.preview, { kurz: courseTitle, termin: courseDate })}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={customerName} />
      <P>
        {t.intro}
      </P>

      <LedgerRow label={t.courseLabel} value={courseTitle} />
      <LedgerRow label={t.whenLabel} value={courseDate} />
      <LedgerRow label={t.placeLabel} value={courseLocation} />
      {courseDuration ? (
        <LedgerRow label={t.durationLabel} value={courseDuration} />
      ) : null}
      <LedgerRow
        label={t.personsLabel}
        value={`${partySize} ${partySize === 1 ? "osoba" : partySize < 5 ? "osoby" : "osob"}`}
      />
      {payOnSiteAmount ? (
        <LedgerRow
          label={t.payOnSite}
          value={payOnSiteAmount}
          strong
          tone="olive"
        />
      ) : null}
      <LedgerEnd />

      {courseNote ? <Note>{courseNote}</Note> : null}

      <P>
        {t.clothes}
        {payOnSiteAmount ? <> {t.payOnSiteHow}</> : null}
      </P>

      <P>
        {fill(t.cannotCome, { telefon: CONTACT_PHONE })}
      </P>

      {reservationLink ? (
        <ButtonRow>
          <EmailButton href={reservationLink}>{t.viewReservation}</EmailButton>
        </ButtonRow>
      ) : null}

      <Signature closing={t.closing} />
    </EmailLayout>
  )
}

export const CourseReminderEmail = (props: CourseReminderEmailProps) => (
  <CourseReminderEmailComponent {...props} />
)

// Mock data for preview/development
const mockCourseReminder: CourseReminderEmailProps = {
  customerName: "Jana Nováková",
  courseTitle: "Parkour workshop pro dospělé",
  courseDate: "sobota 12. 9. 2026 10:00",
  courseLocation: "Písek",
  courseDuration: "3 hodiny",
  partySize: 2,
  courseNote:
    "Vezměte si prosím ručník a přezůvky — všechno ostatní máme připravené.",
  payOnSiteAmount: "2 600 Kč",
  reservationLink:
    "https://familyofmove.cz/cz/kurzy/rezervace/res_123?token=abc",
}

const Preview = () => <CourseReminderEmailComponent {...mockCourseReminder} />
Preview.displayName = "Preview"
export default Preview
