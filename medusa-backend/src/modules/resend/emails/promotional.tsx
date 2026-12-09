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
import { storeLink } from "../../../lib/storefront-url"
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

/**
 * Kód, zvýhodnění a platnost se vykreslí jen s reálnými hodnotami — routa
 * kampaní je vyžaduje, ale výchozí mockový kód („Výrobky20") nesmí mít
 * šanci odejít ostrým e-mailem.
 */
function PromotionalEmailComponent({
  customerName,
  discountCode,
  discountPercentage,
  expiryDate,
  productLink = "",
  unsubscribeLink = "",
  receivingReason = "Tuto zprávu dostáváte jako odběratel novinek z mé dílny."
}: PromotionalEmailProps) {
  const productUrl = productLink || storeLink()
  return (
    <EmailLayout
      preview={
        discountCode
          ? `Kousky z dílny za nižší cenu — s kódem ${discountCode}.`
          : "Kousky z dílny za nižší cenu."
      }
    >
      <Eyebrow>Z dílny</Eyebrow>
      <EmailH1 accent="nižší cenu.">Kousky za</EmailH1>

      <Greeting name={customerName} />
      <P>
        na kousky z mé dílny teď platí nižší cena. Pokud jste některý delší
        dobu zvažovali, možná je ta chvíle se k němu vrátit.
      </P>

      {discountCode ? <LedgerRow label="Kód" value={discountCode} strong /> : null}
      {discountPercentage ? (
        <LedgerRow label="Zvýhodnění" value={discountPercentage} />
      ) : null}
      {expiryDate ? <LedgerRow label="Platí do" value={expiryDate} /> : null}
      <LedgerEnd />

      {discountCode ? (
        <P style={{ margin: "24px 0 16px" }}>
          Kód stačí zadat při objednávce. Platí na kousky, které mám právě
          skladem.
        </P>
      ) : null}

      {productUrl ? (
        <ButtonRow>
          <EmailButton href={productUrl}>Prohlédnout nabídku</EmailButton>
        </ButtonRow>
      ) : null}

      {/* Legal footer: reason, unsubscribe, sender identity. Without a signed
          link the honest opt-out is a reply — never a dead placeholder URL. */}
      {unsubscribeLink ? (
        <P small>
          {receivingReason} Odhlásit se můžete{" "}
          <Link
            href={unsubscribeLink}
            style={{ color: brand.ink, textDecoration: "underline" }}
          >
            zde
          </Link>
          .
        </P>
      ) : (
        <P small>
          {receivingReason} Pokud podobné zprávy dostávat nechcete, napište mi na info@eshop.example a už vám je posílat nebudu.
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
  discountCode: "Výrobky20",
  discountPercentage: "20%",
  expiryDate: "31. prosince 2024",
  productLink: "https://eshop.example/products",
  unsubscribeLink: "https://eshop.example/unsubscribe"
}

export default () => <PromotionalEmailComponent {...mockPromotional} />
