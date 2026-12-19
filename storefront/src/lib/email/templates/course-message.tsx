import {
  ButtonRow,
  CONTACT_EMAIL,
  CONTACT_PHONE,
  EmailButton,
  EmailH1,
  EmailLayout,
  Eyebrow,
  Greeting,
  LedgerEnd,
  LedgerRow,
  P,
  Signature,
} from "../components/email-ui"
import { csOnly, fill, useCopy } from "../components/email-i18n"

/**
 * Zpráva majitelky všem účastníkům termínu („zpozdím se o 30 minut",
 * „přineste si zástěru"). Rozesílá `api/admin/courses/terms/[id]/message`.
 *
 * Text píše majitelka vlastními slovy — šablona ho jen obalí oslovením,
 * shrnutím termínu (ať je jasné, kterého kurzu se zpráva týká) a podpisem.
 * Jen česky, jako všechny kurzové e-maily (kurzy se prodávají jen na /cz).
 */

interface CourseMessageEmailProps {
  customerName?: string
  courseTitle?: string
  /** Už naformátované (Europe/Prague). */
  courseDate?: string
  courseLocation?: string
  /** Text majitelky; konce řádků se zachovají. */
  message?: string
  /** Podepsaný odkaz na rezervaci. */
  reservationLink?: string
  /** E-mail má Reply-To na dílnu — „stačí odpovědět" je pravda. */
  canReply?: boolean
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  preview: "Zpráva ke kurzu {kurz} — {termin}.",
  eyebrow: "Kurz · zpráva z e-shopu",
  courseLabel: "Kurz",
  whenLabel: "Kdy",
  placeLabel: "Kde",
  whyCourse: "Píšeme vám, protože máte rezervaci na tenhle termín.",
  replyHere: "Kdybyste se potřebovali ozvat, stačí na tento e-mail odpovědět.",
  replyContact: "Kdybyste se potřebovali ozvat, napište nám na {email} nebo zavolejte na {telefon}.",
  viewReservation: "Zobrazit rezervaci",
  closing: "Těšíme se na vás,",
})

function CourseMessageEmailComponent({
  customerName = "Vážený zákazníku",
  courseTitle = "Parkour workshop pro dospělé",
  courseDate = "sobota 12. 9. 2026 10:00",
  courseLocation = "Písek",
  message = "",
  reservationLink = "",
  canReply = false,
}: CourseMessageEmailProps) {
  const t = useCopy(COPY)
  return (
    <EmailLayout preview={fill(t.preview, { kurz: courseTitle, termin: courseDate })}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={courseDate}>{courseTitle}</EmailH1>

      <Greeting name={customerName} />
      <P style={{ whiteSpace: "pre-line" }}>{message}</P>

      <LedgerRow label={t.courseLabel} value={courseTitle} />
      <LedgerRow label={t.whenLabel} value={courseDate} />
      <LedgerRow label={t.placeLabel} value={courseLocation} />
      <LedgerEnd />

      <P small>
        {t.whyCourse}{" "}
        {canReply ? t.replyHere : fill(t.replyContact, { email: CONTACT_EMAIL, telefon: CONTACT_PHONE })}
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

export const CourseMessageEmail = (props: CourseMessageEmailProps) => (
  <CourseMessageEmailComponent {...props} />
)

// Mock data for preview/development
const mockCourseMessage: CourseMessageEmailProps = {
  customerName: "Jana Nováková",
  courseTitle: "Parkour workshop pro dospělé",
  courseDate: "sobota 12. 9. 2026 10:00",
  courseLocation: "Písek",
  message:
    "Omlouváme se — zdržíme se asi o 30 minut. Začneme tedy v 10:30.\nPokud můžete, přineste si prosím vlastní zástěru.",
  reservationLink:
    "https://familyofmove.cz/cz/kurzy/rezervace/res_123?token=abc",
  canReply: true,
}

const Preview = () => <CourseMessageEmailComponent {...mockCourseMessage} />
Preview.displayName = "Preview"
export default Preview
