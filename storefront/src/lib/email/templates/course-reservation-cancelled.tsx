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
 * Sent when the owner cancels ONE reservation (not the whole term — that is
 * course-term-cancelled). With automatic refunds in play the money may
 * already be on its way back, and a refund without a word of explanation is
 * exactly the e-mail gap this template closes. Three money stories:
 *
 * - `refunded` — the ComGate refund already ran; the amount is coming back.
 * - `manual_refund` — paid, but the automatic refund did not succeed; the
 *   owner returns it by hand and the customer is promised a follow-up.
 * - `unpaid` — nothing was paid; just the cancellation itself.
 *
 * `cancelledByCustomer` switches the voice: the customer's own cancel is
 * confirmed as *their* action („na vaši žádost jsme zrušili"), while the
 * owner's cancel keeps announcing ours — and only the latter apologises for
 * a possible misunderstanding.
 */

interface CourseReservationCancelledEmailProps {
  customerName?: string
  courseTitle?: string
  /** Already formatted in Europe/Prague. */
  courseDate?: string
  courseLocation?: string
  partySize?: number
  totalAmount?: string
  variant?: "refunded" | "manual_refund" | "unpaid"
  /** True when the customer cancelled the reservation themselves. */
  cancelledByCustomer?: boolean
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  preview: "Rezervace kurzu {kurz} je zrušená.",
  eyebrow: "Kurz · rezervace",
  title: "Vaše rezervace",
  accent: "je zrušená.",
  introByCustomer: "vaši rezervaci kurzu jsme na vaši žádost zrušili. Pro pořádek, čeho se týkala:",
  introByMe: "vaši rezervaci kurzu jsme zrušili. Pro pořádek, čeho se týkala:",
  courseLabel: "Kurz",
  termLabel: "Termín",
  placeLabel: "Kde",
  personsLabel: "Počet osob",
  paidLabel: "Zaplaceno",
  moneyBack: "Částku {castka} vám vracíme zpět na účet, ze kterého jste platili — obvykle dorazí do několika dní. Nemusíte nic dělat.",
  moneyBackManual: "Zaplacenou částku {castka} vám vrátíme v plné výši. Ozveme se vám co nejdřív kvůli vrácení peněz — nemusíte nic dělat.",
  nextTimeByCustomer: "Kdybyste si to rozmysleli, budeme rádi, když si vyberete z dalších termínů — a s jakýmkoli dotazem nám napište na eshop@familyofmove.cz.",
  nextTimeByMe: "Kdyby šlo o nedorozumění nebo jste měli jakýkoli dotaz, napište nám na eshop@familyofmove.cz. A budeme rádi, když si vyberete z dalších termínů.",
  pickNewTerm: "Vybrat nový termín",
  closingByCustomer: "Přejeme hezký den,",
  closingByMe: "Děkujeme za pochopení,",
})

function CourseReservationCancelledEmailComponent({
  customerName = "Vážený zákazníku",
  courseTitle = "Parkour workshop pro dospělé",
  courseDate = "sobota 12. 9. 2026 10:00",
  courseLocation = "Písek",
  partySize = 1,
  totalAmount = "1 200 Kč",
  variant = "unpaid",
  cancelledByCustomer = false,
}: CourseReservationCancelledEmailProps) {
  const base = storefrontBase()
  const coursesUrl = base ? `${base}/kurzy` : ""
  const paid = variant === "refunded" || variant === "manual_refund"
  const t = useCopy(COPY)
  return (
    <EmailLayout preview={fill(t.preview, { kurz: courseTitle })}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={customerName} />
      <P>
        {cancelledByCustomer
          ? t.introByCustomer : t.introByMe}
      </P>

      <LedgerRow label={t.courseLabel} value={courseTitle} />
      <LedgerRow label={t.termLabel} value={courseDate} />
      <LedgerRow label={t.placeLabel} value={courseLocation} />
      <LedgerRow
        label={t.personsLabel}
        value={`${partySize} ${partySize === 1 ? "osoba" : partySize < 5 ? "osoby" : "osob"}`}
      />
      {paid ? (
        <LedgerRow label={t.paidLabel} value={totalAmount} strong tone="clay" />
      ) : null}
      <LedgerEnd />

      {variant === "refunded" ? (
        <Note tone="clay">
          {fill(t.moneyBack, { castka: totalAmount })}
        </Note>
      ) : variant === "manual_refund" ? (
        <Note tone="clay">
          {fill(t.moneyBackManual, { castka: totalAmount })}
        </Note>
      ) : null}

      <P>
        {cancelledByCustomer
          ? t.nextTimeByCustomer : t.nextTimeByMe}
      </P>

      {coursesUrl ? (
        <ButtonRow>
          <EmailButton href={coursesUrl} variant="ghost">
            {t.pickNewTerm}
          </EmailButton>
        </ButtonRow>
      ) : null}

      <Signature closing={cancelledByCustomer ? t.closingByCustomer : t.closingByMe} />
    </EmailLayout>
  )
}

export const CourseReservationCancelledEmail = (
  props: CourseReservationCancelledEmailProps
) => <CourseReservationCancelledEmailComponent {...props} />

// Mock data for preview/development
const mockCourseReservationCancelled: CourseReservationCancelledEmailProps = {
  customerName: "Jana Nováková",
  courseTitle: "Parkour workshop pro dospělé",
  courseDate: "sobota 12. 9. 2026 10:00",
  courseLocation: "Písek",
  partySize: 2,
  totalAmount: "2 200 Kč",
  variant: "refunded",
}

const Preview = () => (
  <CourseReservationCancelledEmailComponent
    {...mockCourseReservationCancelled}
  />
)
Preview.displayName = "Preview"
export default Preview
