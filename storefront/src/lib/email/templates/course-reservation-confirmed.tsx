import { Link } from "@react-email/components"
import {
  brand,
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
import {
  COURSE_NO_WITHDRAWAL_NOTICE,
  COURSE_TERMS_ARTICLE,
  hasCourseCancellationTerms,
} from "../shared/course-legal"

const linkStyle = { color: brand.ink, textDecoration: "underline" } as const

interface CourseReservationConfirmedEmailProps {
  customerName?: string
  courseTitle?: string
  /** Already formatted in Europe/Prague — templates do no timezone math. */
  courseDate?: string
  courseLocation?: string
  /** "3 hodiny" or "" when the term has no duration. */
  courseDuration?: string
  partySize?: number
  totalAmount?: string
  /**
   * "paid" once the card payment arrived, "on_site" for pay-at-the-door,
   * "awaiting_payment" the moment an online reservation is created — before
   * anybody knows how the card payment went.
   */
  variant?: "paid" | "on_site" | "awaiting_payment" | "payment_failed"
  /** Odkaz „Zaplatit" rovnou na bránu (čeká na platbu / platba neprošla / doplatek). */
  paymentLink?: string
  /** Úprava počtu osob: `supplement` = doplatit, `refund` = vráceno, `refund_manual` = vrátíme ručně. */
  changeKind?: "" | "supplement" | "refund" | "refund_manual"
  /** Částka doplatku / vrácení, naformátovaná. */
  changeAmount?: string
  /** Zaplaceno celkem a zbývá — u úpravy. */
  paidAmount?: string
  amountDue?: string
  /** Signed link to the reservation page. */
  reservationLink?: string
  /** Our copy of the iDoklad invoice PDF — empty when not (yet) issued. */
  invoicePdfUrl?: string
  /** Faktura jde s e-mailem jako příloha. */
  invoiceAttached?: boolean
  /** Pozvánka na kurz (PDF) — prázdné u „čeká na platbu". */
  invitationUrl?: string
  /** Pozvánka jde s e-mailem jako příloha. */
  invitationAttached?: boolean
  /** Poučení o výjimce z odstoupení (§ 1837 písm. j) OZ) — `modules/course/legal.ts`. */
  noWithdrawalNotice?: string
  /**
   * Storno podmínky kurzů — právní údaj `course.cancellation` z administrace
   * (`courseCancellationTerms`). Prázdné nebo se `[[DOPLNIT` = ještě
   * nedoplněné: šablona je necituje a odkáže na OP čl. X.
   */
  cancellationTerms?: string
  /** Obchodní podmínky, kapitola Kurzy (`…/smluvni-podminky#kurzy`). */
  termsLink?: string
  /** Znění OP, se kterým zákazník rezervoval („15. 10. 2026"). */
  termsVersionLabel?: string
  /** Stránka toho znění na webu (`…/smluvni-podminky/<verze>`) — když PDF není. */
  termsVersionUrl?: string
  /** Zveřejněné PDF toho znění — prázdné, když není (pracovní / nenahrané). */
  termsPdfUrl?: string
  /** PDF obchodních podmínek jde s e-mailem jako příloha. */
  termsAttached?: boolean
  /** Resend přílohu odmítl a e-mail odešel bez ní (doplní provider). */
  attachments_failed?: boolean
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  previewPaid: "Platba za kurz {kurz} ({termin}) dorazila, rezervace je potvrzená.",
  previewFailed: "Platba za kurz {kurz} ({termin}) neprošla. Místo vám držíme, zkuste to prosím znovu.",
  previewAwaiting: "Rezervaci kurzu {kurz} ({termin}) máme, platba zatím nedorazila.",
  previewOnSite: "Rezervace kurzu {kurz} ({termin}) je potvrzená, platíte na místě.",
  eyebrowChange: "Kurz · úprava rezervace",
  eyebrowPaid: "Kurz · platba přijata",
  eyebrowFailed: "Kurz · platba neprošla",
  eyebrow: "Kurz · rezervace",
  title: "Vaše rezervace",
  titleFailed: "Platba neprošla,",
  titleSupplement: "Změna rezervace",
  titleChanged: "Rezervace je upravená,",
  accentPaid: "je zaplacená a potvrzená.",
  accentOnSite: "je potvrzená.",
  accentAwaiting: "čeká na platbu.",
  accentFailed: "místo vám pořád držíme.",
  accentSupplement: "čeká na doplatek.",
  accentRefund: "rozdíl vám vracíme.",
  introPaid: "platba dorazila, děkujeme. Rezervace kurzu je tím potvrzená a místo je vaše. Tady je přehled:",
  introOnSite: "děkujeme za rezervaci kurzu, je potvrzená. Zaplatíte na místě, hotově nebo kartou. Tady je přehled:",
  introAwaiting: "děkujeme za rezervaci kurzu. Platba kartou k nám zatím nedorazila; místo vám mezitím držíme. Tady je přehled:",
  introFailed: "platba za rezervaci kurzu neprošla nebo byla zrušená — nic jsme vám nestrhli. Místo vám ale pořád držíme, stačí zaplatit znovu. Tady je přehled:",
  introSupplement: "změnu počtu osob máme. Platit začne, jakmile doplatíte rozdíl {rozdil} — tlačítkem níž. Do té doby platí rezervace, jak byla. Přehled po změně:",
  introRefund: "změnu počtu osob máme. Rozdíl {rozdil} vám vracíme stejnou cestou, jakou jste platili — obvykle dorazí do několika dní. Tady je přehled:",
  introRefundManual: "změnu počtu osob máme. Rozdíl {rozdil} vám vrátíme — automaticky to tentokrát nešlo, ozveme se vám. Tady je přehled:",
  courseLabel: "Kurz",
  whenLabel: "Kdy",
  placeLabel: "Kde",
  durationLabel: "Délka",
  personsLabel: "Počet osob",
  totalPriceLabel: "Cena celkem",
  paidLabel: "Zaplaceno",
  toPayExtraLabel: "K doplacení",
  refundingLabel: "Vracíme",
  toPayLabel: "K zaplacení",
  onSitePriceLabel: "Cena (na místě)",
  justCome: "Teď už stačí jen přijít. Vezměte si pohodlné oblečení, kterému se může ušpinit; vše ostatní máme připravené.",
  attachedBoth: "V příloze najdete pozvánku na kurz a fakturu (PDF).",
  attachedInvitation: "V příloze najdete pozvánku na kurz (PDF).",
  attachedInvoice: "V příloze najdete fakturu (PDF).",
  invitationHow: "Pozvánku si můžete vytisknout, nebo ji jen mít v telefonu.",
  failedHow: "Tlačítkem Zaplatit níž otevřete novou platbu. Jakmile projde, pošleme vám potvrzení s pozvánkou a fakturou.",
  failedHold: "Místo vám držíme 24 hodin od rezervace, potom ho nabídneme dalším zájemcům. Kdyby platba kartou nešla, napište nám a domluvíme se.",
  awaitingHow: "Pokud jste platbu kartou dokončili, nemusíte nic dělat. Jakmile ji banka potvrdí, pošleme vám potvrzení s pozvánkou a fakturou.",
  awaitingHold: "Kdyby platba neprošla nebo jste ji nestihli dokončit, zaplatíte tlačítkem níž. Místo vám držíme 24 hodin, potom ho nabídneme dalším zájemcům.",
  onSiteHow: "Kurz zaplatíte na místě, hotově nebo kartou. Vezměte si pohodlné oblečení, kterému se může ušpinit; vše ostatní máme připravené.",
  ifCannotCome: "Kdyby vám termín nevyšel.",
  payExtra: "Doplatit {castka}",
  payAgain: "Zaplatit znovu",
  payNow: "Zaplatit",
  viewReservation: "Zobrazit rezervaci",
  viewAndPay: "Zobrazit rezervaci a zaplatit",
  invitationPdf: "Pozvánka (PDF)",
  invoicePdf: "Stáhnout fakturu (PDF)",
  closing: "Děkujeme a těšíme se,",
})

/** Věta o přílohách — jen o tom, co opravdu přišlo. */
function AttachmentsNote({
  invitationAttached,
  invoiceAttached,
}: {
  invitationAttached: boolean
  invoiceAttached: boolean
}) {
  const t = useCopy(COPY)
  if (!invitationAttached && !invoiceAttached) return null
  return (
    <Note>
      {invitationAttached && invoiceAttached ? t.attachedBoth : invitationAttached ? t.attachedInvitation : t.attachedInvoice}
      {invitationAttached ? <> {t.invitationHow}</> : null}
    </Note>
  )
}

function CourseReservationConfirmedEmailComponent({
  customerName = "Vážený zákazníku",
  courseTitle = "Parkour workshop pro dospělé",
  courseDate = "sobota 12. 9. 2026 10:00",
  courseLocation = "Písek",
  courseDuration = "",
  partySize = 1,
  totalAmount = "1 200 Kč",
  variant = "on_site",
  reservationLink = "",
  paymentLink = "",
  changeKind = "",
  changeAmount = "",
  paidAmount = "",
  amountDue = "",
  invoicePdfUrl = "",
  invoiceAttached = false,
  invitationUrl = "",
  invitationAttached = false,
  // Výchozí poučení = konstanta: i notifikace uložená před zavedením poučení
  // (bez toho klíče v `data`) se při opakovaném odeslání vykreslí s ním.
  // Storno bez údaje = odkaz na OP čl. X, jako u nevyplněných podmínek.
  noWithdrawalNotice = COURSE_NO_WITHDRAWAL_NOTICE,
  cancellationTerms = "",
  termsLink = "",
  termsVersionLabel = "",
  termsVersionUrl = "",
  termsPdfUrl = "",
  termsAttached = false,
  attachments_failed = false,
}: CourseReservationConfirmedEmailProps) {
  const paid = variant === "paid"
  /* Rezervace založená, platba ještě nedoputovala. Není to chyba — zákazník
     se z brány vrátí dřív, než dorazí ověřené oznámení. */
  const awaiting = variant === "awaiting_payment"
  /* Platba na bráně zrušená, zamítnutá nebo vypršelá — místo pořád držím. */
  const failed = variant === "payment_failed"
  const supplement = changeKind === "supplement"
  const refund = changeKind === "refund" || changeKind === "refund_manual"
  const changed = supplement || refund
  const unpaid = awaiting || failed || supplement
  // Zástupný text `[[DOPLNIT …]]` zákazník nikdy neuvidí.
  const termsReady = hasCourseCancellationTerms(cancellationTerms)
  const attached = termsAttached && !attachments_failed
  const versionSuffix = termsVersionLabel ? ` (znění od ${termsVersionLabel})` : ""
  const t = useCopy(COPY)
  return (
    <EmailLayout
      preview={
        fill(paid ? t.previewPaid : failed ? t.previewFailed : awaiting ? t.previewAwaiting : t.previewOnSite, {
          kurz: courseTitle,
          termin: courseDate,
        })
      }
    >
      <Eyebrow>
        {changed ? t.eyebrowChange : paid ? t.eyebrowPaid : failed ? t.eyebrowFailed : t.eyebrow}
      </Eyebrow>
      <EmailH1
        accent={
          supplement
            ? t.accentSupplement
            : refund
              ? t.accentRefund
              : paid
                ? t.accentPaid
                : failed
                  ? t.accentFailed
                  : awaiting
                    ? t.accentAwaiting
                    : t.accentOnSite
        }
      >
        {supplement ? t.titleSupplement : changed ? t.titleChanged : failed ? t.titleFailed : t.title}
      </EmailH1>

      <Greeting name={customerName} />
      <P>
        {supplement
          ? fill(t.introSupplement, { rozdil: changeAmount })
          : changeKind === "refund"
            ? fill(t.introRefund, { rozdil: changeAmount })
            : changeKind === "refund_manual"
              ? fill(t.introRefundManual, { rozdil: changeAmount })
              : paid
                ? t.introPaid
                : failed
                  ? t.introFailed
                  : awaiting
                    ? t.introAwaiting
                    : t.introOnSite}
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
      {changed ? (
        <>
          <LedgerRow label={t.totalPriceLabel} value={totalAmount} />
          <LedgerRow label={t.paidLabel} value={paidAmount} />
          {supplement ? <LedgerRow label={t.toPayExtraLabel} value={amountDue} strong tone="olive" /> : null}
          {refund ? <LedgerRow label={t.refundingLabel} value={changeAmount} strong tone="olive" /> : null}
        </>
      ) : (
        <LedgerRow
          label={paid ? t.paidLabel : unpaid ? t.toPayLabel : t.onSitePriceLabel}
          value={totalAmount}
          strong
          tone="olive"
        />
      )}
      <LedgerEnd />

      {paid ? (
        <>
          <P>
            {t.justCome}
          </P>
          <AttachmentsNote
            invitationAttached={invitationAttached}
            invoiceAttached={invoiceAttached}
          />
        </>
      ) : failed ? (
        <>
          <P>
            {t.failedHow}
          </P>
          <Note>
            {t.failedHold}
          </Note>
        </>
      ) : awaiting ? (
        <>
          <P>
            {t.awaitingHow}
          </P>
          <Note>
            {t.awaitingHold}
          </Note>
        </>
      ) : (
        <>
          <P>
            {t.onSiteHow}
          </P>
          <AttachmentsNote invitationAttached={invitationAttached} invoiceAttached={false} />
        </>
      )}

      {/* Potvrzení smlouvy v textové podobě (§ 1827 odst. 2 OZ): poučení,
          že od kurzu v pevném termínu nelze odstoupit do 14 dnů (§ 1837
          písm. j) OZ), a storno podmínky, které platí místo toho. Dokud
          nejsou doplněné, odkaz na jejich místo v OP — ne zástupný text. */}
      <P>
        <strong>{t.ifCannotCome}</strong> {noWithdrawalNotice}
      </P>
      {termsReady ? (
        <>
          <P>{cancellationTerms}</P>
          {termsLink ? (
            <P small>
              Celé znění najdete v{" "}
              <Link href={termsLink} style={linkStyle}>
                obchodních podmínkách (kapitola Kurzy)
              </Link>
              .
            </P>
          ) : null}
        </>
      ) : (
        <P>
          Storno podmínky kurzů jsou v obchodních podmínkách, {COURSE_TERMS_ARTICLE}
          {termsLink ? (
            <>
              {" — "}
              <Link href={termsLink} style={linkStyle}>
                zobrazit na webu
              </Link>
            </>
          ) : null}
          .
        </P>
      )}
      {/* Obchodní podmínky té verze, se kterou zákazník rezervoval — PDF
          v příloze, nebo aspoň odkaz, když příloha neprošla. Bez PDF (pracovní
          znění, nebo verze vydaná ve Studiu, kterou backend ještě nezná)
          aspoň datum znění a jeho stránka — nikdy jiné znění místo něj. */}
      {attached ? (
        <P small>
          Obchodní podmínky{versionSuffix}, podle kterých rezervace platí,
          máte v příloze tohoto e-mailu (PDF).
        </P>
      ) : termsPdfUrl ? (
        <P small>
          Obchodní podmínky{versionSuffix}, podle kterých rezervace platí, si
          můžete{" "}
          <Link href={termsPdfUrl} style={linkStyle}>
            stáhnout jako PDF
          </Link>
          .
        </P>
      ) : termsVersionLabel ? (
        <P small>
          Rezervace platí podle obchodních podmínek ve znění od {termsVersionLabel}
          {termsVersionUrl ? (
            <>
              {" — "}
              <Link href={termsVersionUrl} style={linkStyle}>
                zobrazit na webu
              </Link>
            </>
          ) : null}
          .
        </P>
      ) : null}

      {reservationLink || invoicePdfUrl || invitationUrl || paymentLink ? (
        <ButtonRow>
          {unpaid && paymentLink ? (
            <>
              <EmailButton href={paymentLink}>
                {supplement ? fill(t.payExtra, { castka: amountDue }) : failed ? t.payAgain : t.payNow}
              </EmailButton>{" "}
            </>
          ) : null}
          {reservationLink ? (
            <EmailButton href={reservationLink} variant={unpaid && paymentLink ? "ghost" : undefined}>
              {unpaid && !paymentLink ? t.viewAndPay : t.viewReservation}
            </EmailButton>
          ) : null}
          {invitationUrl && !invitationAttached ? (
            <>
              {" "}
              <EmailButton href={invitationUrl} variant="ghost">
                {t.invitationPdf}
              </EmailButton>
            </>
          ) : null}
          {invoicePdfUrl && !invoiceAttached ? (
            <>
              {" "}
              <EmailButton href={invoicePdfUrl} variant="ghost">
                {t.invoicePdf}
              </EmailButton>
            </>
          ) : null}
        </ButtonRow>
      ) : null}

      <Signature closing={t.closing} />
    </EmailLayout>
  )
}

export const CourseReservationConfirmedEmail = (
  props: CourseReservationConfirmedEmailProps
) => <CourseReservationConfirmedEmailComponent {...props} />

// Mock data for preview/development
const mockCourseReservationConfirmed: CourseReservationConfirmedEmailProps = {
  customerName: "Jana Nováková",
  courseTitle: "Parkour workshop pro dospělé",
  courseDate: "sobota 12. 9. 2026 10:00",
  courseLocation: "Písek",
  courseDuration: "3 hodiny",
  partySize: 2,
  totalAmount: "2 200 Kč",
  variant: "paid",
  reservationLink: "https://familyofmove.cz/cz/kurzy/rezervace/res_123?token=abc",
  invoicePdfUrl: "https://familyofmove.cz/faktura-20260042.pdf",
  invoiceAttached: true,
  invitationUrl: "https://media.familyofmove.cz/courses/res_123/pozvanka.pdf",
  invitationAttached: true,
  termsLink: "https://familyofmove.cz/cz/smluvni-podminky#kurzy",
}

const Preview = () => (
  <CourseReservationConfirmedEmailComponent
    {...mockCourseReservationConfirmed}
  />
)
Preview.displayName = "Preview"
export default Preview
