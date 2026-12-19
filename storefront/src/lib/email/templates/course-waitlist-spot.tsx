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
 * Sent to a waitlist entry the moment enough seats free up for their whole
 * party. Honest about the one thing that matters: seats are free NOW but not
 * held — the reservation form is first come, first served. One send per
 * entry, ever (`notified_at` + the notification dedupe key).
 */

interface CourseWaitlistSpotEmailProps {
  customerName?: string
  courseTitle?: string
  /** Already formatted in Europe/Prague. */
  courseDate?: string
  courseLocation?: string
  partySize?: number
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  preview: "Na kurzu {kurz} se uvolnilo místo — můžete si ho rezervovat.",
  eyebrow: "Kurz · volné místo",
  title: "Na kurzu je volné místo,",
  accent: "můžete si ho rezervovat.",
  intro: "napsali jste si o zprávu, až se na obsazeném termínu uvolní místo — a právě se to stalo.",
  enoughSpots: "Volných míst je teď dost pro {kolik}.",
  courseLabel: "Kurz",
  whenLabel: "Kdy",
  placeLabel: "Kde",
  hurry: "Místo držíme tomu, kdo dřív dokončí rezervaci — tak prosím neotálejte.",
  bookSpot: "Rezervovat místo",
  noInterest: "Kdyby vás termín mezitím přestal lákat, nemusíte dělat vůbec nic — tohle je jediná zpráva, kterou vám k němu pošleme.",
})

function CourseWaitlistSpotEmailComponent({
  customerName = "Vážený zákazníku",
  courseTitle = "Parkour workshop pro dospělé",
  courseDate = "sobota 12. 9. 2026 10:00",
  courseLocation = "Písek",
  partySize = 1,
}: CourseWaitlistSpotEmailProps) {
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
        {partySize > 1 ? <> {fill(t.enoughSpots, { kolik: partySize === 2 ? "oba" : `všech ${partySize}` })}</> : null}
      </P>

      <LedgerRow label={t.courseLabel} value={courseTitle} />
      <LedgerRow label={t.whenLabel} value={courseDate} />
      <LedgerRow label={t.placeLabel} value={courseLocation} />
      <LedgerEnd />

      <Note tone="clay">
        {t.hurry}
      </Note>

      {coursesUrl ? (
        <ButtonRow>
          <EmailButton href={coursesUrl}>{t.bookSpot}</EmailButton>
        </ButtonRow>
      ) : null}

      <P>
        {t.noInterest}
      </P>

      <Signature />
    </EmailLayout>
  )
}

export const CourseWaitlistSpotEmail = (
  props: CourseWaitlistSpotEmailProps
) => <CourseWaitlistSpotEmailComponent {...props} />

// Mock data for preview/development
const mockCourseWaitlistSpot: CourseWaitlistSpotEmailProps = {
  customerName: "Jana Nováková",
  courseTitle: "Parkour workshop pro dospělé",
  courseDate: "sobota 12. 9. 2026 10:00",
  courseLocation: "Písek",
  partySize: 2,
}

const Preview = () => (
  <CourseWaitlistSpotEmailComponent {...mockCourseWaitlistSpot} />
)
Preview.displayName = "Preview"
export default Preview
