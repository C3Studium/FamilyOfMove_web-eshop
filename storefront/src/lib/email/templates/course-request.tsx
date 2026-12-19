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
 * Žádost o místo na plně obsazeném termínu kurzu (`course_waitlist`).
 *
 * Tři chvíle, jedna šablona:
 * - `received` — žádost přišla; nic se neplatí, majitelka se ozve,
 * - `approved` — výjimka schválená; v rezervaci si zákazník vybere platbu
 *   (kartou / na místě) a potvrdí obchodní podmínky — do 24 hodin,
 * - `denied` — omluva, případně se vzkazem majitelky.
 */

interface CourseRequestEmailProps {
  variant?: "received" | "approved" | "denied"
  customerName?: string
  courseTitle?: string
  /** Už naformátované (Europe/Prague). */
  courseDate?: string
  courseLocation?: string
  partySize?: number
  /** Cena celkem (jen u schválené). */
  totalAmount?: string
  /** Odkaz do rezervace, kde si vybere platbu (jen u schválené). */
  reservationLink?: string
  /** Vzkaz majitelky k rozhodnutí. */
  decisionNote?: string
}

const persons = (count: number) => (count === 1 ? "1 osoba" : count < 5 ? `${count} osoby` : `${count} osob`)

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  previewApproved: "Místo na kurzu {kurz} pro vás máme — stačí vybrat platbu.",
  previewDenied: "Na kurzu {kurz} vám bohužel místo nabídnout nemůžeme.",
  previewReceived: "Žádost o místo na kurzu {kurz} máme — ozveme se vám.",
  eyebrowApproved: "Kurz · žádost schválena",
  eyebrowDenied: "Kurz · žádost",
  eyebrowReceived: "Kurz · žádost o místo",
  titleApproved: "Dobrá zpráva,",
  accentApproved: "místo pro vás máme.",
  titleDenied: "Je nám líto,",
  accentDenied: "tentokrát to nepůjde.",
  titleReceived: "Žádost máme,",
  accentReceived: "ozveme se vám.",
  introApproved: "termín byl plně obsazený, ale uděláme pro vás výjimku. Rezervaci jsme vám připravili — stačí v ní vybrat, jak zaplatíte, a potvrdit podmínky.",
  introDenied: "děkujeme za zájem o kurz. Na tenhle termín vám bohužel místo navíc nabídnout nemůžeme — kapacita je opravdu plná.",
  introReceived: "děkujeme za žádost o místo na kurzu. Termín je plně obsazený, takže se podíváme, jestli pro vás můžeme udělat výjimku, a ozveme se — e-mailem, nebo vám zavoláme. Zatím nic neplatíte.",
  courseLabel: "Kurz",
  whenLabel: "Kdy",
  placeLabel: "Kde",
  personsLabel: "Počet osob",
  priceLabel: "Cena",
  howToPay: "Zaplatit můžete hned kartou, nebo až na místě před začátkem kurzu. Místo vám držíme 24 hodin — když se do té doby rezervace nepotvrdí, nabídneme ho dalším zájemcům.",
  confirmReservation: "Potvrdit rezervaci",
  otherTerm: "Rezervovat si můžete jiný termín — nové termíny pravidelně vypisujeme.",
  pickOtherTerm: "Vybrat jiný termín",
  spotNote: "Kdyby se mezitím místo uvolnilo, napíšeme vám i tak.",
})

function CourseRequestEmailComponent({
  variant = "received",
  customerName = "Vážený zákazníku",
  courseTitle = "Parkour workshop pro dospělé",
  courseDate = "sobota 12. 9. 2026 10:00",
  courseLocation = "Písek",
  partySize = 1,
  totalAmount = "",
  reservationLink = "",
  decisionNote = "",
}: CourseRequestEmailProps) {
  const base = storefrontBase()
  const coursesUrl = base ? `${base}/kurzy#rezervace` : ""
  const approved = variant === "approved"
  const denied = variant === "denied"
  const t = useCopy(COPY)

  return (
    <EmailLayout
      preview={
        fill(approved ? t.previewApproved : denied ? t.previewDenied : t.previewReceived, { kurz: courseTitle })
      }
    >
      <Eyebrow>{approved ? t.eyebrowApproved : denied ? t.eyebrowDenied : t.eyebrowReceived}</Eyebrow>
      <EmailH1 accent={approved ? t.accentApproved : denied ? t.accentDenied : t.accentReceived}>
        {approved ? t.titleApproved : denied ? t.titleDenied : t.titleReceived}
      </EmailH1>

      <Greeting name={customerName} />
      <P>
        {approved
          ? t.introApproved
          : denied
            ? t.introDenied
            : t.introReceived}
      </P>

      <LedgerRow label={t.courseLabel} value={courseTitle} />
      <LedgerRow label={t.whenLabel} value={courseDate} />
      <LedgerRow label={t.placeLabel} value={courseLocation} />
      <LedgerRow label={t.personsLabel} value={persons(partySize)} />
      {approved && totalAmount ? <LedgerRow label={t.priceLabel} value={totalAmount} strong tone="olive" /> : null}
      <LedgerEnd />

      {decisionNote ? <Note>{decisionNote}</Note> : null}

      {approved ? (
        <>
          <P>
            {t.howToPay}
          </P>
          {reservationLink ? (
            <ButtonRow>
              <EmailButton href={reservationLink}>{t.confirmReservation}</EmailButton>
            </ButtonRow>
          ) : null}
        </>
      ) : denied ? (
        <>
          <P>{t.otherTerm}</P>
          {coursesUrl ? (
            <ButtonRow>
              <EmailButton href={coursesUrl}>{t.pickOtherTerm}</EmailButton>
            </ButtonRow>
          ) : null}
        </>
      ) : (
        <Note>{t.spotNote}</Note>
      )}

      <Signature />
    </EmailLayout>
  )
}

export const CourseRequestEmail = (props: CourseRequestEmailProps) => <CourseRequestEmailComponent {...props} />

const mock: CourseRequestEmailProps = {
  variant: "approved",
  customerName: "Jana Nováková",
  courseTitle: "Parkour workshop pro dospělé",
  courseDate: "sobota 12. 9. 2026 10:00",
  courseLocation: "Písek",
  partySize: 3,
  totalAmount: "3 000 Kč",
  reservationLink: "https://familyofmove.cz/cz/kurzy/rezervace/res_123?token=abc",
}

const Preview = () => <CourseRequestEmailComponent {...mock} />
Preview.displayName = "Preview"
export default Preview
