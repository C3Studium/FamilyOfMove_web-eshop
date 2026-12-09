import {
  brand,
  EmailH1,
  EmailLayout,
  Eyebrow,
  Greeting,
  MultiLine,
  P,
  Signature,
} from "../components/email-ui"
import { useCopy } from "../components/email-i18n"
import type { Localized } from "../../../lib/email-locale"

/**
 * Odůvodnění, proč recenze v e-shopu není (nařízení o digitálních službách,
 * čl. 17; právní brief G3, 29. 11. 2026). Jde autorovi, když majitelka recenzi
 * nepovolí, skryje nebo archivuje — s důvodem, který v administraci vybrala.
 */
export interface ReviewHiddenEmailProps {
  customerName?: string | null
  productTitle?: string | null
  reviewTitle?: string | null
  /** „nepovolili" / „skryli" — co se s recenzí stalo. */
  action?: "rejected" | "hidden" | null
  reason?: string | null
}

export const COPY: Localized<{
  preview: string
  eyebrow: string
  title: string
  accent: string
  rejected: string
  hidden: string
  reasonLabel: string
  appeal: string
  closing: string
}> = {
  cs: {
    preview: "Vaše recenze v e-shopu není — tady je proč.",
    eyebrow: "Recenze · Rozhodnutí",
    title: "Vaše",
    accent: "recenze.",
    rejected: "děkuji za recenzi. Tentokrát jsem ji v e-shopu nezveřejnila",
    hidden: "vaši recenzi jsem v e-shopu skryla",
    reasonLabel: "Důvod",
    appeal:
      "Pokud s rozhodnutím nesouhlasíte, odpovězte prosím na tento e-mail — rozhodnutí ráda znovu posoudím. Recenzi můžete také upravit a poslat znovu.",
    closing: "S pozdravem,",
  },
  sk: {
    preview: "Vaša recenzia v e-shope nie je — tu je prečo.",
    eyebrow: "Recenzia · Rozhodnutie",
    title: "Vaša",
    accent: "recenzia.",
    rejected: "ďakujem za recenziu. Tentoraz som ju v e-shope nezverejnila",
    hidden: "vašu recenziu som v e-shope skryla",
    reasonLabel: "Dôvod",
    appeal:
      "Ak s rozhodnutím nesúhlasíte, odpovedzte prosím na tento e-mail — rozhodnutie rada znovu posúdim. Recenziu môžete aj upraviť a poslať znovu.",
    closing: "S pozdravom,",
  },
  pl: {
    preview: "Państwa opinia nie jest widoczna w sklepie — oto powód.",
    eyebrow: "Opinia · Decyzja",
    title: "Państwa",
    accent: "opinia.",
    rejected: "dziękuję za opinię. Tym razem jej nie opublikowałam",
    hidden: "Państwa opinię ukryłam w sklepie",
    reasonLabel: "Powód",
    appeal:
      "Jeśli nie zgadzają się Państwo z decyzją, proszę odpowiedzieć na tego e-maila — chętnie ją ponownie rozważę. Opinię można też poprawić i wysłać ponownie.",
    closing: "Z pozdrowieniami,",
  },
  de: {
    preview: "Ihre Bewertung ist im Shop nicht sichtbar — hier ist der Grund.",
    eyebrow: "Bewertung · Entscheidung",
    title: "Ihre",
    accent: "Bewertung.",
    rejected: "danke für Ihre Bewertung. Diesmal habe ich sie nicht veröffentlicht",
    hidden: "ich habe Ihre Bewertung im Shop ausgeblendet",
    reasonLabel: "Grund",
    appeal:
      "Wenn Sie mit der Entscheidung nicht einverstanden sind, antworten Sie bitte auf diese E-Mail — ich prüfe sie gern noch einmal. Sie können die Bewertung auch bearbeiten und erneut senden.",
    closing: "Mit freundlichen Grüßen,",
  },
  en: {
    preview: "Your review is not shown in the shop — here is why.",
    eyebrow: "Review · Decision",
    title: "Your",
    accent: "review.",
    rejected: "thank you for your review. This time I did not publish it",
    hidden: "I have hidden your review in the shop",
    reasonLabel: "Reason",
    appeal:
      "If you disagree with the decision, please reply to this e-mail — I will gladly look at it again. You can also edit the review and send it again.",
    closing: "Kind regards,",
  },
}

function ReviewHiddenEmailComponent({ customerName, productTitle, reviewTitle, action, reason }: ReviewHiddenEmailProps) {
  const t = useCopy(COPY)
  const what = [productTitle, reviewTitle ? `„${reviewTitle}"` : null].filter(Boolean).join(" — ")
  return (
    <EmailLayout preview={t.preview}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>
      <Greeting name={customerName} />
      <P>
        {action === "hidden" ? t.hidden : t.rejected}
        {what ? ` (${what})` : ""}.
      </P>
      {reason?.trim() ? (
        <P style={{ color: brand.ink }}>
          <span style={{ color: brand.muted }}>{t.reasonLabel}: </span>
          <MultiLine value={reason} />
        </P>
      ) : null}
      <P>{t.appeal}</P>
      <Signature closing={t.closing} />
    </EmailLayout>
  )
}

export const ReviewHiddenEmail = (props: ReviewHiddenEmailProps) => <ReviewHiddenEmailComponent {...props} />

export default () => (
  <ReviewHiddenEmailComponent
    customerName="Jana"
    productTitle="Pítko pro ptáčky"
    reviewTitle="Krásné"
    action="hidden"
    reason="Recenze obsahuje osobní údaje jiné osoby."
  />
)
