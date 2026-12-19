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
  P,
  Signature,
} from "../components/email-ui"
import { csOnly, fill, useCopy } from "../components/email-i18n"
import { storeLink } from "../shared/storefront-url"
import {
  NewsletterBlocksEmail,
  NewsletterSenderLine,
  type EmailNewsletterBlock,
} from "./newsletter-blocks"

interface PromotionalEmailProps {
  customerName?: string;
  discountCode?: string;
  discountPercentage?: string;
  expiryDate?: string;
  productLink?: string;
  unsubscribeLink?: string;
  /**
   * The legal „proč to dostáváte" line. Defaults to the newsletter wording;
   * the workbench thank-you sends this mail to customers who may never have
   * subscribed, and must say so truthfully instead.
   */
  receivingReason?: string;
  /**
   * Block-composed newsletters from the admin's „Napsat" editor ride on this
   * registered template key. When `blocks` is present the whole rendering is
   * delegated to `newsletter-blocks.tsx`; without it the original discount
   * layout below renders unchanged, so the legacy campaigns route keeps
   * working. The subject travels in `data.subject` (the provider lets it win
   * over the template default).
   */
  subject?: string;
  preheader?: string;
  blocks?: EmailNewsletterBlock[];
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  previewCode: "Zboží za nižší cenu — s kódem {kod}.",
  preview: "Zboží za nižší cenu.",
  eyebrow: "Z e-shopu",
  title: "Kousky za",
  accent: "nižší cenu.",
  intro: "na vybrané zboží teď platí nižší cena. Pokud jste některý delší dobu zvažovali, možná je ta chvíle se k němu vrátit.",
  codeLabel: "Kód",
  benefitLabel: "Zvýhodnění",
  validLabel: "Platí do",
  howTo: "Kód stačí zadat při objednávce. Platí na kousky, které máme právě skladem.",
  browse: "Prohlédnout nabídku",
  why: "Tuto zprávu dostáváte jako odběratel novinek z našeho e-shopu.",
  unsubscribeBefore: "Odhlásit se můžete",
  unsubscribeLinkText: "zde",
  unsubscribeFooter: "Pokud podobné zprávy dostávat nechcete, napište nám na eshop@familyofmove.cz a už vám je posílat nebudeme.",
})

/**
 * Kód, zvýhodnění a platnost se vykreslí jen s reálnými hodnotami — routa
 * kampaní je vyžaduje, ale výchozí mockový kód („FOM20") nesmí mít
 * šanci odejít ostrým e-mailem.
 */
function PromotionalEmailComponent({
  customerName,
  discountCode,
  discountPercentage,
  expiryDate,
  productLink = "",
  unsubscribeLink = "",
  receivingReason
}: PromotionalEmailProps) {
  const productUrl = productLink || storeLink()
  const t = useCopy(COPY)
  const why = receivingReason ?? t.why
  return (
    <EmailLayout
      preview={
        discountCode ? fill(t.previewCode, { kod: discountCode }) : t.preview
      }
    >
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={customerName} />
      <P>
        {t.intro}
      </P>

      {discountCode ? <LedgerRow label={t.codeLabel} value={discountCode} strong /> : null}
      {discountPercentage ? (
        <LedgerRow label={t.benefitLabel} value={discountPercentage} />
      ) : null}
      {expiryDate ? <LedgerRow label={t.validLabel} value={expiryDate} /> : null}
      <LedgerEnd />

      {discountCode ? (
        <P style={{ margin: "24px 0 16px" }}>
          {t.howTo}
        </P>
      ) : null}

      {productUrl ? (
        <ButtonRow>
          <EmailButton href={productUrl}>{t.browse}</EmailButton>
        </ButtonRow>
      ) : null}

      {/* Legal footer: reason, unsubscribe, sender identity. Without a signed
          link the honest opt-out is a reply — never a dead placeholder URL. */}
      {unsubscribeLink ? (
        <P small>
          {why} {t.unsubscribeBefore}{" "}
          <Link
            href={unsubscribeLink}
            style={{ color: brand.ink, textDecoration: "underline" }}
          >
            {t.unsubscribeLinkText}
          </Link>
          .
        </P>
      ) : (
        <P small>
          {why} {t.unsubscribeFooter}
        </P>
      )}
      <P small style={{ margin: "8px 0 0" }}>
        <NewsletterSenderLine />
      </P>
      <Signature />
    </EmailLayout>
  )
}

export const PromotionalEmail = (props: PromotionalEmailProps) =>
  props.blocks && props.blocks.length ? (
    <NewsletterBlocksEmail
      subject={props.subject}
      preheader={props.preheader}
      blocks={props.blocks}
      unsubscribeLink={props.unsubscribeLink}
    />
  ) : (
    <PromotionalEmailComponent {...props} />
  )

// Mock data for preview/development
const mockPromotional: PromotionalEmailProps = {
  customerName: "Jan Novák",
  discountCode: "FOM20",
  discountPercentage: "20%",
  expiryDate: "31. prosince 2024",
  productLink: "https://familyofmove.cz/products",
  unsubscribeLink: "https://familyofmove.cz/unsubscribe"
}

const Preview = () => <PromotionalEmailComponent {...mockPromotional} />
Preview.displayName = "Preview"
export default Preview
