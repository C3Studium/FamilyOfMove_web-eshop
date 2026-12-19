import {
  ButtonRow,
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
import { storefrontBase } from "../shared/storefront-url"

/**
 * Sent by the hourly expiry job when an online reservation stayed unpaid for
 * 24 hours and its seats were released. The tone is matter-of-fact, not
 * scolding — an interrupted payment is usually a closed tab, not a decision —
 * and the button leads back to the kurzy page, which itself says whether the
 * term still has room (no promises made here that the page can't keep).
 */

interface CoursePaymentExpiredEmailProps {
  customerName?: string
  courseTitle?: string
  /** Already formatted in Europe/Prague. */
  courseDate?: string
  courseLocation?: string
  partySize?: number
  totalAmount?: string
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  preview: "Rezervace kurzu {kurz} vypršela — platba nedorazila, místo jsme uvolnili.",
  eyebrow: "Kurz · rezervace",
  title: "Rezervace vypršela,",
  accent: "platba nedorazila.",
  intro: "u vaší rezervace kurzu jsme čekali na platbu kartou, ale do 24 hodin nedorazila. Rezervaci jsme proto uvolnili, aby místa nezůstala blokovaná — tak to děláme u všech nedokončených plateb, nic se neděje.",
  courseLabel: "Kurz",
  termLabel: "Termín",
  placeLabel: "Kde",
  personsLabel: "Počet osob",
  unpaidLabel: "Cena (nezaplaceno)",
  bookAgainNote: "Pokud o kurz pořád máte zájem, stačí si místo rezervovat znovu — zabere to minutu.",
  bookAgain: "Rezervovat znovu",
  paidMeanwhile: "A kdybyste platbu mezitím odeslali a tahle zpráva vám nesedí, napište nám prosím na eshop@familyofmove.cz — dáme to do pořádku.",
})

function CoursePaymentExpiredEmailComponent({
  customerName = "Vážený zákazníku",
  courseTitle = "Parkour workshop pro dospělé",
  courseDate = "sobota 12. 9. 2026 10:00",
  courseLocation = "Písek",
  partySize = 1,
  totalAmount = "1 200 Kč",
}: CoursePaymentExpiredEmailProps) {
  const base = storefrontBase()
  const coursesUrl = base ? `${base}/kurzy#rezervace` : ""
  const t = useCopy(COPY)
  return (
    <EmailLayout
      preview={fill(t.preview, { kurz: courseTitle })}
    >
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={customerName} />
      <P>
        {t.intro}
      </P>

      <LedgerRow label={t.courseLabel} value={courseTitle} />
      <LedgerRow label={t.termLabel} value={courseDate} />
      <LedgerRow label={t.placeLabel} value={courseLocation} />
      <LedgerRow
        label={t.personsLabel}
        value={`${partySize} ${partySize === 1 ? "osoba" : partySize < 5 ? "osoby" : "osob"}`}
      />
      <LedgerRow label={t.unpaidLabel} value={totalAmount} />
      <LedgerEnd />

      <Note>
        {t.bookAgainNote}
      </Note>

      {coursesUrl ? (
        <ButtonRow>
          <EmailButton href={coursesUrl}>{t.bookAgain}</EmailButton>
        </ButtonRow>
      ) : null}

      <P>
        {t.paidMeanwhile}
      </P>

      <Signature />
    </EmailLayout>
  )
}

export const CoursePaymentExpiredEmail = (
  props: CoursePaymentExpiredEmailProps
) => <CoursePaymentExpiredEmailComponent {...props} />

// Mock data for preview/development
const mockCoursePaymentExpired: CoursePaymentExpiredEmailProps = {
  customerName: "Jana Nováková",
  courseTitle: "Parkour workshop pro dospělé",
  courseDate: "sobota 12. 9. 2026 10:00",
  courseLocation: "Písek",
  partySize: 2,
  totalAmount: "2 600 Kč",
}

const Preview = () => (
  <CoursePaymentExpiredEmailComponent {...mockCoursePaymentExpired} />
)
Preview.displayName = "Preview"
export default Preview
