import { Column, Img, Link, Row, Section, Text } from "@react-email/components"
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
import { NewsletterSenderLine } from "./newsletter-blocks"

type BundlePublishedEmailProps = {
  bundle: {
    id: string
    name: string
    description: string
    thumbnail?: string
    items: Array<{
      id: string
      product_title: string
      variant_title: string
      thumbnail?: string
      unit_price: number
      quantity: number
    }>
    total_price: number
    discount_percentage?: number
    bundle_url: string
  }
  customer?: {
    first_name?: string
    email: string
  }
  /**
   * Per-recipient signed unsubscribe URL. Present on every newsletter fan-out
   * (`lib/newsletter-campaign.ts` builds it and the announce route refuses to
   * send without it) — a bundle announcement to the subscriber list is
   * obchodní sdělení under zák. č. 480/2004 Sb. like any other campaign, so
   * it carries the same legal footer: unsubscribe, sender identity, reason.
   */
  unsubscribeLink?: string
}

/** Texty upravitelné ve Studiu → E-maily; `{značky}` doplňuje šablona. */
export const COPY = csOnly({
  preview: "Nový balíček {balicek} — věci, které se k sobě hodí.",
  eyebrow: "Z e-shopu",
  title: "Nový balíček",
  accent: "z e-shopu.",
  intro: "dali jsme dohromady několik věcí, které se k sobě hodí — a společně vyjdou levněji než po jednom. Rádi vám ho ukážeme.",
  bundleHeading: "Balíček",
  bundleContents: "Co je v balíčku",
  summary: "Souhrn",
  separatelyLabel: "Jednotlivě",
  bundlePriceLabel: "Cena balíčku",
  saving: "Oproti nákupu po jednom ušetříte {uspora}.",
  viewBundle: "Prohlédnout balíček",
  askBundle: "Kdybyste se chtěli na balíček zeptat, uveďte prosím jeho označení: {oznaceni}",
  unsubscribeBefore: "Tento e-mail dostáváte, protože jste se přihlásili k odběru novinek na familyofmove.cz a odběr potvrdili. Odhlásit se můžete kdykoli",
  unsubscribeLinkText: "zde",
})

function BundlePublishedEmailComponent({ bundle, customer, unsubscribeLink }: BundlePublishedEmailProps) {
  const formatter = new Intl.NumberFormat("cs-CZ", {
    style: "currency",
    currencyDisplay: "narrowSymbol",
    currency: "czk",
  })

  const formatPrice = (price: number) => {
    return formatter.format(price)
  }

  const itemsTotal =
    bundle.items?.reduce(
      (total, item) => total + item.unit_price * item.quantity,
      0
    ) || 0
  const savings = itemsTotal - bundle.total_price
  const t = useCopy(COPY)

  return (
    <EmailLayout preview={fill(t.preview, { balicek: bundle.name })}>
      <Eyebrow index="01">{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={customer?.first_name} />
      <P>
        {t.intro}
      </P>

      {/* Balíček */}
      <Section style={{ margin: "32px 0 0" }}>
        <Eyebrow index="02">{t.bundleHeading}</Eyebrow>
        <Text
          style={{
            fontFamily: brand.serif,
            fontSize: "19px",
            lineHeight: "26px",
            color: brand.ink,
            margin: "0 0 8px",
          }}
        >
          {bundle.name}
        </Text>
        <P>{bundle.description}</P>
      </Section>

      {/* Co je v balíčku */}
      <Section style={{ margin: "24px 0 0" }}>
        <Eyebrow index="03">{t.bundleContents}</Eyebrow>
        {bundle.items?.map((item, i) => (
          <Row key={item.id} style={{ borderTop: `1px solid ${brand.line}` }}>
            <Column
              style={{ width: "68px", padding: "14px 14px 14px 0", verticalAlign: "top" }}
            >
              {item.thumbnail ? (
                <Img
                  src={item.thumbnail}
                  alt={item.product_title ?? ""}
                  width="56"
                  height="66"
                  style={{
                    borderRadius: "10px",
                    objectFit: "cover",
                    backgroundColor: brand.stone,
                  }}
                />
              ) : (
                <div
                  style={{
                    width: "56px",
                    height: "66px",
                    borderRadius: "10px",
                    backgroundColor: brand.stone,
                  }}
                />
              )}
            </Column>
            <Column style={{ padding: "14px 0", verticalAlign: "top" }}>
              <Text
                style={{
                  fontFamily: brand.sans,
                  fontSize: "10px",
                  lineHeight: "14px",
                  letterSpacing: "1.8px",
                  color: brand.faint,
                  margin: "0 0 4px",
                }}
              >
                {String(i + 1).padStart(2, "0")}
              </Text>
              <Text
                style={{
                  fontFamily: brand.serif,
                  fontSize: "17px",
                  lineHeight: "22px",
                  color: brand.ink,
                  margin: 0,
                }}
              >
                {item.product_title}
              </Text>
              {item.variant_title ? (
                <Text
                  style={{
                    fontFamily: brand.sans,
                    fontSize: "12px",
                    lineHeight: "18px",
                    color: brand.muted,
                    margin: "2px 0 0",
                  }}
                >
                  {item.variant_title}
                  {item.quantity > 1 ? ` · ${item.quantity} ks` : ""}
                </Text>
              ) : null}
            </Column>
            <Column
              align="right"
              style={{ padding: "14px 0", verticalAlign: "top", width: "110px" }}
            >
              <Text
                style={{
                  fontFamily: brand.serif,
                  fontSize: "16px",
                  lineHeight: "22px",
                  color: brand.ink,
                  margin: 0,
                }}
              >
                {formatPrice(item.unit_price * item.quantity)}
              </Text>
            </Column>
          </Row>
        ))}
        <LedgerEnd />
      </Section>

      {/* Souhrn */}
      <Section style={{ margin: "32px 0 0" }}>
        <Eyebrow index="04">{t.summary}</Eyebrow>
        <LedgerRow
          label={t.separatelyLabel}
          value={
            <span style={{ textDecoration: "line-through" }}>
              {formatPrice(itemsTotal)}
            </span>
          }
          tone="clay"
        />
        <LedgerRow
          label={t.bundlePriceLabel}
          value={formatPrice(bundle.total_price)}
          strong
        />
        <LedgerEnd />
      </Section>

      {savings > 0 ? (
        <Note tone="olive">
          {fill(t.saving, { uspora: formatPrice(savings) })}
        </Note>
      ) : null}

      <ButtonRow>
        <EmailButton href={bundle.bundle_url}>{t.viewBundle}</EmailButton>
      </ButtonRow>

      <P small>
        {fill(t.askBundle, { oznaceni: bundle.id })}
      </P>

      {unsubscribeLink ? (
        <Section
          style={{ borderTop: `1px solid ${brand.line}`, margin: "32px 0 0" }}
        >
          <P small style={{ margin: "16px 0 0" }}>
            {t.unsubscribeBefore}{" "}
            <Link
              href={unsubscribeLink}
              style={{ color: brand.ink, textDecoration: "underline" }}
            >
              {t.unsubscribeLinkText}
            </Link>
            .
          </P>
          <P small style={{ margin: "8px 0 0" }}>
            <NewsletterSenderLine />
          </P>
        </Section>
      ) : null}
      <Signature />
    </EmailLayout>
  )
}

export const bundlePublishedEmail = (props: BundlePublishedEmailProps) => (
  <BundlePublishedEmailComponent {...props} />
)

// Mock data for preview/development
const mockBundlePublished = {
  bundle: {
    id: "bundle_01JSNXDH9BPJWWKVW03B9E9KW8",
    name: "Set pro začátečníky",
    description: "Kompletní sada pro všechny, kdo chtějí začít s parkourem. Mikina, tričko a tepláky v jedné ceně.",
    total_price: 2500,
    discount_percentage: 15,
    bundle_url: "https://familyofmove.cz/bundles/bundle-01JSNXDH9BPJWWKVW03B9E9KW8",
    thumbnail: "https://medusa-public-images.s3.eu-west-1.amazonaws.com/sweatshirt-vintage-front.png",
    items: [
      {
        id: "item_01",
        product_title: "Mikina s kapucí",
        variant_title: "Černá · M",
        thumbnail: "https://medusa-public-images.s3.eu-west-1.amazonaws.com/sweatshirt-vintage-front.png",
        unit_price: 800,
        quantity: 1
      },
      {
        id: "item_02",
        product_title: "Tričko Family of Move",
        variant_title: "Bílá · L",
        thumbnail: "https://medusa-public-images.s3.eu-west-1.amazonaws.com/sweatshirt-vintage-front.png",
        unit_price: 1200,
        quantity: 1
      },
      {
        id: "item_03",
        product_title: "Tepláky Family of Move",
        variant_title: "Šedá · M",
        thumbnail: "https://medusa-public-images.s3.eu-west-1.amazonaws.com/sweatshirt-vintage-front.png",
        unit_price: 600,
        quantity: 1
      },
      {
        id: "item_04",
        product_title: "Pytel na záda",
        variant_title: "Černý",
        thumbnail: "https://medusa-public-images.s3.eu-west-1.amazonaws.com/sweatshirt-vintage-front.png",
        unit_price: 250,
        quantity: 1
      }
    ]
  },
  customer: {
    first_name: "Marie",
    email: "marie.novakova@email.com"
  }
}

const Preview = () => <BundlePublishedEmailComponent {...mockBundlePublished} />
Preview.displayName = "Preview"
export default Preview
