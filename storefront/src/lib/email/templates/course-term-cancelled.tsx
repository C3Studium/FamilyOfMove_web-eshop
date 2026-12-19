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

interface CourseTermCancelledEmailProps {
  customerName?: string
  courseTitle?: string
  /** Already formatted in Europe/Prague. */
  courseDate?: string
  courseLocation?: string
  partySize?: number
  totalAmount?: string
  /** True when this booking was paid by card. */
  paidOnline?: boolean
  /**
   * True when the booking was paid in cash at the studio. Nothing to refund
   * automatically — but the money is just as real, and until this existed the
   * e-mail said nothing about it at all.
   */
  paidOnSite?: boolean
  /**
   * True when the ComGate refund already went through — the money is on its
   * way back on its own. False (with `paidOnline`) means the automatic
   * refund did not succeed and the owner returns it by hand.
   */
  refundedAutomatically?: boolean
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  preview: "Termín kurzu {kurz} musíme zrušit — omlouváme se.",
  eyebrow: "Kurz · zrušený termín",
  title: "Termín kurzu se ruší,",
  accent: "omlouváme se.",
  intro: "moc se omlouváme — termín kurzu, na který jste měli rezervaci, musíme zrušit. Mrzí nás to, a tady je, co to pro vás znamená.",
  courseLabel: "Kurz",
  originalDate: "Původní termín",
  placeLabel: "Kde",
  personsLabel: "Počet osob",
  paidLabel: "Zaplaceno",
  moneyBack: "Částku {castka} vám vracíme zpět na účet, ze kterého jste platili — obvykle dorazí do několika dní. Nemusíte nic dělat.",
  moneyBackManual: "Zaplacenou částku vám vrátíme v plné výši. Ozveme se vám co nejdřív kvůli vrácení peněz — nemusíte nic dělat.",
  moneyBackOnSite: "Částku {castka} jste platili u nás na místě, takže vám ji vrátíme stejnou cestou — ozveme se vám co nejdřív a domluvíme se, jak vám ji předat. Nemusíte nic dělat.",
  newTerms: "Jakmile vypíšeme nové termíny, najdete je na webu v sekci Kurzy — budeme rádi, když si některý vyberete. A s čímkoli nám napište na eshop@familyofmove.cz.",
  pickNewTerm: "Vybrat nový termín",
  closing: "Omlouváme se a děkujeme za pochopení,",
})

function CourseTermCancelledEmailComponent({
  customerName = "Vážený zákazníku",
  courseTitle = "Parkour workshop pro dospělé",
  courseDate = "sobota 12. 9. 2026 10:00",
  courseLocation = "Písek",
  partySize = 1,
  totalAmount = "1 200 Kč",
  paidOnline = false,
  paidOnSite = false,
  refundedAutomatically = false,
}: CourseTermCancelledEmailProps) {
  const base = storefrontBase()
  const coursesUrl = base ? `${base}/kurzy` : ""
  const t = useCopy(COPY)
  return (
    <EmailLayout preview={fill(t.preview, { kurz: courseTitle })}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={customerName} />
      <P>
        {t.intro}
      </P>

      <LedgerRow label={t.courseLabel} value={courseTitle} />
      <LedgerRow label={t.originalDate} value={courseDate} />
      <LedgerRow label={t.placeLabel} value={courseLocation} />
      <LedgerRow
        label={t.personsLabel}
        value={`${partySize} ${partySize === 1 ? "osoba" : partySize < 5 ? "osoby" : "osob"}`}
      />
      {paidOnline || paidOnSite ? (
        <LedgerRow label={t.paidLabel} value={totalAmount} strong tone="clay" />
      ) : null}
      <LedgerEnd />

      {/*
        Peníze musí být zmíněné u KAŽDÉHO, kdo zaplatil — nejen u karty.
        Kdo platil hotově na místě, nemá kam vracet automaticky, ale jeho
        peníze u nás leží úplně stejně; dřív o nich tenhle e-mail mlčel.
      */}
      {paidOnline ? (
        refundedAutomatically ? (
          <Note tone="clay">
            {fill(t.moneyBack, { castka: totalAmount })}
          </Note>
        ) : (
          <Note tone="clay">
            {t.moneyBackManual}
          </Note>
        )
      ) : paidOnSite ? (
        <Note tone="clay">
          {fill(t.moneyBackOnSite, { castka: totalAmount })}
        </Note>
      ) : null}

      <P>
        {t.newTerms}
      </P>

      {coursesUrl ? (
        <ButtonRow>
          <EmailButton href={coursesUrl} variant="ghost">
            {t.pickNewTerm}
          </EmailButton>
        </ButtonRow>
      ) : null}

      <Signature closing={t.closing} />
    </EmailLayout>
  )
}

export const CourseTermCancelledEmail = (
  props: CourseTermCancelledEmailProps
) => <CourseTermCancelledEmailComponent {...props} />

// Mock data for preview/development
const mockCourseTermCancelled: CourseTermCancelledEmailProps = {
  customerName: "Jana Nováková",
  courseTitle: "Parkour workshop pro dospělé",
  courseDate: "sobota 12. 9. 2026 10:00",
  courseLocation: "Písek",
  partySize: 2,
  totalAmount: "2 200 Kč",
  paidOnline: true,
  refundedAutomatically: true,
}

const Preview = () => (
  <CourseTermCancelledEmailComponent {...mockCourseTermCancelled} />
)
Preview.displayName = "Preview"
export default Preview
