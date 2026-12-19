import {
  Column,
  Container,
  Head,
  Heading,
  Html,
  Img,
  Link,
  Preview,
  Row,
  Section,
  Text,
} from "@react-email/components"
import * as React from "react"
import {
  LEGAL_MANIFEST,
  legalPageUrl,
  sellerFacts,
  sellerIdentityLine,
  type LiveLegalFacts,
  type SellerFacts,
} from "../shared/legal"
import type { EmailLineItem } from "../shared/types"
import { piecesLabel, type Localized } from "../shared/email-locale"
import { useCopy, useEmailLocale } from "./email-i18n"

/**
 * Sdílené texty kabátu e-mailu po jazycích (viz `email-i18n.tsx`). Čeština
 * je původní znění; ostatní jsou psané jako od majitelka — první osoba,
 * vykání (PL „Państwo", DE „Sie").
 */
const UI_COPY: Localized<{
  paidFor: string
  hello: string
  helloName: (name: string) => string
  closing: string
  optOutQuestion: string
  optOutLink: string
  optOutWritePrefix: string
  optOutWriteSuffix: string
  seller: string
  terms: string
  complaints: string
  privacy: string
  /** Právní dokumenty jsou jen česky — u PL/DE to patička řekne. */
  docsLanguageNote: string | null
  workshop: string
  tagline: string
  needHelp: string
  rights: string
}> = {
  cs: {
    paidFor: "Za co platíte",
    hello: "Dobrý den,",
    helloName: (name) => `Dobrý den, ${name},`,
    closing: "Přejeme hezký den,",
    optOutQuestion: "Nechcete tyto e-maily?",
    optOutLink: "Odhlásit je jedním kliknutím",
    optOutWritePrefix: "Napište nám na",
    optOutWriteSuffix: "a už je posílat nebudeme.",
    seller: "Prodávající",
    terms: "Obchodní podmínky",
    complaints: "Reklamační řád",
    privacy: "Ochrana osobních údajů",
    docsLanguageNote: null,
    workshop: "Parkour a freerun · Písek",
    tagline:
      "Parkourové kroužky, tábory, workshopy, komunita a merch.",
    needHelp: "Potřebujete poradit? Napište na",
    rights: "Všechna práva vyhrazena.",
  },
  sk: {
    paidFor: "Za čo platíte",
    hello: "Dobrý deň,",
    helloName: (name) => `Dobrý deň, ${name},`,
    closing: "Prajem pekný deň,",
    optOutQuestion: "Nechcete dostávať tieto e-maily?",
    optOutLink: "Odhláste sa jedným kliknutím",
    optOutWritePrefix: "Napíšte nám na",
    optOutWriteSuffix: "a už vám ich posielať nebudeme.",
    seller: "Predávajúci",
    terms: "Obchodné podmienky",
    complaints: "Reklamačný poriadok",
    privacy: "Ochrana osobných údajov",
    docsLanguageNote: null,
    workshop: "Parkour a freerun · Písek",
    tagline:
      "Parkourové krúžky, tábory, workshopy, komunita a merch.",
    needHelp: "Potrebujete poradiť? Napíšte na",
    rights: "Všetky práva vyhradené.",
  },
  pl: {
    paidFor: "Za co Państwo płacą",
    hello: "Dzień dobry,",
    helloName: (name) => `Dzień dobry, ${name},`,
    closing: "Serdecznie pozdrawiam",
    optOutQuestion: "Nie chcą Państwo otrzymywać takich wiadomości?",
    optOutLink: "Wypisz się jednym kliknięciem",
    optOutWritePrefix: "Wystarczy napisać na",
    optOutWriteSuffix: "– nie będziemy ich już wysyłać.",
    seller: "Sprzedawca",
    terms: "Regulamin",
    complaints: "Zasady reklamacji",
    privacy: "Ochrona danych osobowych",
    docsLanguageNote: "dokumenty w języku czeskim",
    workshop: "Parkour i freerun · Písek",
    tagline:
      "Zajęcia parkour, obozy, warsztaty, społeczność i merch.",
    needHelp: "Potrzebują Państwo porady? Proszę napisać na",
    rights: "Wszelkie prawa zastrzeżone.",
  },
  de: {
    paidFor: "Wofür Sie bezahlen",
    hello: "Guten Tag,",
    helloName: (name) => `Guten Tag ${name},`,
    closing: "Herzliche Grüße",
    optOutQuestion: "Sie möchten diese E-Mails nicht mehr erhalten?",
    optOutLink: "Mit einem Klick abmelden",
    optOutWritePrefix: "Schreiben Sie uns an",
    optOutWriteSuffix: "– dann senden wir sie nicht mehr.",
    seller: "Verkäufer",
    terms: "AGB",
    complaints: "Reklamationsordnung",
    privacy: "Datenschutz",
    docsLanguageNote: "Dokumente auf Tschechisch",
    workshop: "Parkour & Freerunning · Písek",
    tagline:
      "Parkour-Kurse, Camps, Workshops, Community und Merch.",
    needHelp: "Haben Sie Fragen? Schreiben Sie an",
    rights: "Alle Rechte vorbehalten.",
  },
  en: {
    paidFor: "What you're paying for",
    hello: "Hello,",
    helloName: (name) => `Hello ${name},`,
    closing: "Warm wishes,",
    optOutQuestion: "Would you rather not receive these e-mails?",
    optOutLink: "Unsubscribe with one click",
    optOutWritePrefix: "Just write to us at",
    optOutWriteSuffix: "and we'll stop sending them.",
    seller: "Seller",
    terms: "Terms and Conditions",
    complaints: "Complaints Policy",
    privacy: "Privacy Policy",
    docsLanguageNote: "documents in Czech",
    workshop: "Parkour & freerunning · Písek",
    tagline:
      "Parkour classes, camps, workshops, community and merch.",
    needHelp: "Need any help? Write to",
    rights: "All rights reserved.",
  },
}

/** Sdílené texty kabátu — pro šablony, které skládají vlastní řádky. */
export const useUiCopy = () => useCopy(UI_COPY)

/* Položky výpisu „za co platíte" skládá `lib/email-items` (jedno místo pro
   objednávku i košík); šablony si typ berou odsud, spolu s `PaidFor`. */
export type { EmailLineItem }

/**
 * Sdílený vizuální systém e-mailů — převod designu storefrontu do řeči,
 * které rozumí e-mailoví klienti.
 *
 * Zdrojem je skutečný design storefrontu (SCSS, ne Tailwind config):
 * inkoust `#20211c` + krémová `#ffe8d6` nesou vše, oliva/šalvěj jsou akcent,
 * struktura je vlasová linka (ledger), ne boxy; serif nadpisy váhy 400
 * s kurzívním akcentem; verzálkové mikropopisky s prostrkáním.
 *
 * E-mailová omezení, která tu platí všude: žádný flex/grid, žádné gradienty,
 * žádné rgba (barvy jsou předem složené do plných hexů), žádné web fonty —
 * Sentient → Georgia, Sansation → Helvetica.
 */
export const brand = {
  ink: "#111111",
  /** Text odstavců — inkoust v 80 % kryvosti, složený nad krémovou. */
  body: "#444444",
  /** Sekundární text — inkoust v 66 % nad krémovou. */
  muted: "#666666",
  /** Popisky a ornament — inkoust v 50 % nad krémovou. */
  faint: "#888888",
  cream: "#ffffff",
  paper: "#f5f5f5",
  sage: "#bbbbbb",
  olive: "#555555",
  clay: "#777777",
  danger: "#ae0202",
  /** Vlasová linka — inkoust ve 20 % nad krémovou. */
  line: "#cccccc",
  /** Kamenná podkladová pro chybějící fotografie objektů. */
  stone: "#dddddd",
  serif: "Arial, Helvetica, sans-serif",
  sans: "'Helvetica Neue', Helvetica, Arial, sans-serif",
} as const

/**
 * Záložní kontakt pro texty šablon. Patička (`EmailLayout`) bere e-mail
 * a telefon z živých právních údajů a na tyhle konstanty sahá jen bez nich.
 */
export const CONTACT_EMAIL = "eshop@familyofmove.cz"
export const CONTACT_PHONE = "+420 728 181 288"

/**
 * Živé právní údaje (administrace → Právní údaje) pro patičku a identitu
 * odesílatele.
 *
 * Kontext, ne props: e-mailů je přes padesát a všechny sdílí `EmailLayout`
 * — údaje by jinak musely projít každou šablonou. Resend provider je
 * přečte při odeslání a obalí jimi vykreslený e-mail (`withEmailLegalFacts`);
 * vykreslení zůstává synchronní. Bez kontextu (náhledy, testy, nastavení
 * nejde přečíst) platí identita z manifestu právních dokumentů.
 */
export const EmailLegalFactsContext = React.createContext<LiveLegalFacts | null>(null)

/** Obalí e-mail živými údaji; bez nich ho vrátí, jak je. */
export const withEmailLegalFacts = (
  email: React.ReactNode,
  facts: LiveLegalFacts | null | undefined
): React.ReactNode =>
  facts ? (
    <EmailLegalFactsContext.Provider value={facts}>{email}</EmailLegalFactsContext.Provider>
  ) : (
    email
  )

/**
 * Odesílatel, když e-mail neposílá e-shop — aktivity pořádá spolek, ne prodávající
 * e-shopu. Patička, podpis i kontakt pak nesou jeho údaje a odkazy na obchodní
 * podmínky e-shopu zmizí.
 */
export type EmailSender = {
  name: string
  address?: string
  ico?: string
  registry?: string
  email: string
  phone?: string
}
export const EmailSenderContext = React.createContext<EmailSender | null>(null)

/** Živé údaje z kontextu (nebo `null`) — pro šablony, které skládají vlastní řádek. */
export const useEmailLegalFacts = (): LiveLegalFacts | null =>
  React.useContext(EmailLegalFactsContext)

/** Prodávající pro tento e-mail — živé údaje, jinak manifest. */
export const useSellerFacts = (): SellerFacts =>
  sellerFacts(LEGAL_MANIFEST, useEmailLegalFacts())

const eyebrowStyle: React.CSSProperties = {
  fontFamily: brand.sans,
  fontSize: "11px",
  lineHeight: "16px",
  fontWeight: 700,
  letterSpacing: "2.2px",
  textTransform: "uppercase",
  color: brand.olive,
  margin: "0 0 14px",
}

/** Verzálkový mikropopisek — „štítek na zdi galerie“. `index` dá „01 · “. */
export const Eyebrow = ({
  children,
  index,
  style,
}: {
  children: React.ReactNode
  index?: string
  style?: React.CSSProperties
}) => (
  <Text style={{ ...eyebrowStyle, ...style }}>
    {index ? `${index} · ` : null}
    {children}
  </Text>
)

/**
 * Hlavní nadpis — serif, váha 400, nikdy tučně. Druhý řádek (`accent`)
 * je podpisový vzor storefrontu: kurzíva zabarvená do olivy.
 */
export const EmailH1 = ({
  children,
  accent,
}: {
  children: React.ReactNode
  accent?: React.ReactNode
}) => (
  <Heading
    as="h1"
    style={{
      fontFamily: brand.serif,
      fontSize: "34px",
      lineHeight: "38px",
      fontWeight: 400,
      letterSpacing: "-0.5px",
      color: brand.ink,
      margin: "0 0 20px",
    }}
  >
    {children}
    {accent ? (
      <>
        <br />
        <em style={{ color: brand.olive, fontWeight: 400 }}>{accent}</em>
      </>
    ) : null}
  </Heading>
)

/** Odstavec běžného textu. */
export const P = ({
  children,
  small,
  style,
}: {
  children: React.ReactNode
  small?: boolean
  style?: React.CSSProperties
}) => (
  <Text
    style={{
      fontFamily: brand.sans,
      fontSize: small ? "13px" : "15px",
      lineHeight: small ? "20px" : "24px",
      color: small ? brand.muted : brand.body,
      margin: "0 0 16px",
      /* Nový řádek z administrace (Emaily, poznámka ke kurzu, zpráva
         zákazníkovi…) zůstane novým řádkem (15. 11. 2026). */
      whiteSpace: "pre-line",
      ...style,
    }}
  >
    {children}
  </Text>
)

/**
 * Oslovení. `customerName()` v `lib/customer-email.ts` vrací celé jméno
 * v 1. pádě, nebo náhradu „Vážený zákazníku“ — „Dobrý den, Vážený
 * zákazníku,“ je dvojité oslovení, proto náhrada i prázdné jméno
 * shodně končí u prostého „Dobrý den,“.
 */
export const Greeting = ({ name }: { name?: string | null }) => {
  const ui = useUiCopy()
  const trimmed = (name ?? "").trim()
  // Náhrada „Vážený zákazníku" (z `customerName()`) se pozná v každém
  // jazyce stejně — do cizojazyčného e-mailu se pak nedostane.
  const usable = trimmed && !/^vážen/i.test(trimmed)
  return <P>{usable ? ui.helloName(trimmed) : ui.hello}</P>
}

/**
 * Řádek účetní knihy — popisek vlevo (verzálky, prostrkání), hodnota vpravo.
 * `strong` přepne hodnotu do serifu pro součty; `tone` přebarví hodnotu.
 */
export const LedgerRow = ({
  label,
  value,
  strong,
  tone,
}: {
  label: React.ReactNode
  value: React.ReactNode
  strong?: boolean
  tone?: "ink" | "olive" | "clay" | "danger"
}) => {
  const valueColor =
    tone === "olive"
      ? brand.olive
      : tone === "clay"
        ? brand.clay
        : tone === "danger"
          ? brand.danger
          : brand.ink
  return (
    <Row style={{ borderTop: `1px solid ${brand.line}` }}>
      <Column style={{ padding: "11px 0", verticalAlign: "top" }}>
        <Text
          style={{
            fontFamily: brand.sans,
            fontSize: "11px",
            lineHeight: "18px",
            fontWeight: 700,
            letterSpacing: "1.8px",
            textTransform: "uppercase",
            color: brand.faint,
            margin: 0,
          }}
        >
          {label}
        </Text>
      </Column>
      <Column
        align="right"
        style={{ padding: "11px 0", verticalAlign: "top" }}
      >
        <Text
          style={
            strong
              ? {
                  fontFamily: brand.serif,
                  fontSize: "19px",
                  lineHeight: "24px",
                  fontWeight: 400,
                  color: valueColor,
                  margin: 0,
                }
              : {
                  fontFamily: brand.sans,
                  fontSize: "15px",
                  lineHeight: "22px",
                  color: valueColor,
                  margin: 0,
                }
          }
        >
          {value}
        </Text>
      </Column>
    </Row>
  )
}

/**
 * Víceřádková hodnota do `LedgerRow` (adresa, seznam položek „název · varianta
 * · N ks · částka"): `\n` → `<br/>`. E-mailové klienty `white-space: pre-line`
 * v tabulkách nectí spolehlivě, proto skutečné zalomení.
 */
export const MultiLine = ({ value }: { value: string }) => {
  const lines = String(value ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length)
  return (
    <>
      {lines.map((line, index) => (
        <span key={index}>
          {line}
          {index < lines.length - 1 ? <br /> : null}
        </span>
      ))}
    </>
  )
}

/** Uzavírací vlasová linka pod blokem LedgerRow. */
export const LedgerEnd = () => (
  <Section style={{ borderTop: `1px solid ${brand.line}`, height: "1px" }} />
)

/**
 * „Za co platíte" — položky, kterých se platba týká.
 *
 * ## Proč to existuje
 *
 * E-mail o platbě uváděl jen číslo objednávky, způsob platby a částku. Kdo
 * u nás koupil dvakrát za týden, z něj nepoznal, které z těch dvou
 * objednávek se peníze týkají — a u „platba neprošla" nebo „vracíme peníze"
 * je to horší: zákazník má řešit peníze a neví za co. Faktura to říká, ale
 * ta je příloha, kterou si nikdo neotvírá, aby se podíval, co koupil.
 *
 * U výrobků se vypíší řádky s fotkou (e-mail pak vypadá jako to, co si
 * zákazník koupil); u kurzů a poukazů stačí text — fotku položky nemají a
 * „název · termín · počet míst" řekne vše. Služby (balné, doběrečné) jdou
 * drobným řádkem bez fotky, stejně jako v potvrzení objednávky, aby součet
 * dával smysl a přitom nepřebily výrobky.
 *
 * Bez položek nevykreslí nic — prázdná sekce „za co platíte" je horší než
 * žádná.
 */
export const PaidFor = ({
  items,
  heading,
  photos = true,
}: {
  items?: EmailLineItem[] | null
  heading?: string
  /** Vypnuté u kurzů a poukazů. */
  photos?: boolean
}) => {
  const ui = useUiCopy()
  const ks = piecesLabel(useEmailLocale())
  const lines = (items ?? []).filter((item) => item?.title)
  if (!lines.length) {
    return null
  }
  /* Pořadové číslo jen u zboží — balné pod ním není druhá položka. */
  const poradi = new Map<EmailLineItem, string>()
  let pocet = 0
  for (const item of lines) {
    if (!item.service) {
      pocet += 1
      poradi.set(item, String(pocet).padStart(2, "0"))
    }
  }

  return (
    <Section style={{ margin: "32px 0 0" }}>
      <Eyebrow>{heading ?? ui.paidFor}</Eyebrow>
      {lines.map((item, index) =>
        item.service ? (
          <Row key={index}>
            {photos ? <Column style={{ width: "68px" }} /> : null}
            <Column style={{ padding: "0 0 12px", verticalAlign: "top" }}>
              <Text
                style={{
                  fontFamily: brand.sans,
                  fontSize: "12px",
                  lineHeight: "18px",
                  color: brand.muted,
                  margin: 0,
                }}
              >
                {item.title}
                {Number(item.quantity) > 1 ? ` · ${item.quantity} ${ks}` : ""}
              </Text>
            </Column>
            <Column
              align="right"
              style={{ padding: "0 0 12px", verticalAlign: "top", width: "110px" }}
            >
              <Text
                style={{
                  fontFamily: brand.sans,
                  fontSize: "12px",
                  lineHeight: "18px",
                  color: brand.muted,
                  margin: 0,
                }}
              >
                {item.amount ?? ""}
              </Text>
            </Column>
          </Row>
        ) : (
          <Row key={index} style={{ borderTop: `1px solid ${brand.line}` }}>
            {photos ? (
              <Column
                style={{ width: "68px", padding: "14px 14px 14px 0", verticalAlign: "top" }}
              >
                {item.thumbnail ? (
                  <Img
                    src={item.thumbnail}
                    alt={item.title}
                    width="56"
                    height="66"
                    style={{
                      borderRadius: "10px",
                      objectFit: "cover",
                      backgroundColor: brand.stone,
                    }}
                  />
                ) : (
                  /* Kamenná plocha místo fotky — prázdné místo by řádek
                     rozhodilo a „chybí obrázek" v klientech vypadá jako chyba. */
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
            ) : null}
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
                {poradi.get(item)}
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
                {item.title}
              </Text>
              {item.subtitle || Number(item.quantity) > 1 ? (
                <Text
                  style={{
                    fontFamily: brand.sans,
                    fontSize: "12px",
                    lineHeight: "18px",
                    color: brand.muted,
                    margin: "2px 0 0",
                  }}
                >
                  {[
                    item.subtitle || "",
                    Number(item.quantity) > 1 ? `${item.quantity} ${ks}` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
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
                {item.amount ?? ""}
              </Text>
            </Column>
          </Row>
        )
      )}
      <LedgerEnd />
    </Section>
  )
}

/**
 * Pilulkové tlačítko podle storefrontu: plný inkoust s krémovým textem
 * (primary), nebo jen vlasový rám (ghost). Šipka „↗“ patří k labelu.
 * Outlook zahodí kulaté rohy — tlačítko zůstane hranaté, ale funkční.
 */
export const EmailButton = ({
  href,
  children,
  variant = "primary",
}: {
  href: string
  children: React.ReactNode
  variant?: "primary" | "ghost"
}) => (
  <Link
    href={href}
    style={{
      display: "inline-block",
      backgroundColor: variant === "primary" ? brand.ink : brand.cream,
      color: variant === "primary" ? brand.cream : brand.ink,
      border: `1px solid ${brand.ink}`,
      borderRadius: "999px",
      padding: "13px 26px",
      fontFamily: brand.sans,
      fontSize: "14px",
      lineHeight: "14px",
      letterSpacing: "0.3px",
      textDecoration: "none",
    }}
  >
    {children}
    <span style={{ paddingLeft: "10px" }}>↗</span>
  </Link>
)

/** Blok pro jedno či dvě tlačítka s korektními rozestupy. */
export const ButtonRow = ({ children }: { children: React.ReactNode }) => (
  <Section style={{ margin: "28px 0" }}>{children}</Section>
)

/**
 * Akcentová poznámka — nahrazuje barevné „alert boxy“: krátká věta
 * v kurzívním serifu za svislou linkou, přesně jako druhý hlas titulků.
 */
export const Note = ({
  children,
  tone = "olive",
}: {
  children: React.ReactNode
  tone?: "olive" | "clay" | "danger"
}) => {
  const color =
    tone === "clay" ? brand.clay : tone === "danger" ? brand.danger : brand.olive
  return (
    <Section
      style={{
        borderLeft: `2px solid ${color}`,
        margin: "24px 0",
      }}
    >
      <Text
        style={{
          fontFamily: brand.serif,
          fontStyle: "italic",
          fontSize: "17px",
          lineHeight: "26px",
          color,
          margin: 0,
          paddingLeft: "16px",
          whiteSpace: "pre-line",
        }}
      >
        {children}
      </Text>
    </Section>
  )
}

/**
 * Podpis majitelka. `closing` je rozloučení nad jménem — výchozí je její
 * vlastní („Přeji hezký den“), e-mail ho může přepsat podle situace
 * („Děkuji a těším se,“ u poptávky, „Mějte se krásně,“ u doručení).
 */
export const Signature = ({ closing }: { closing?: string }) => {
  const ui = useUiCopy()
  const sender = React.useContext(EmailSenderContext)
  /* Adresa provozovny z backendu (Právní údaje v adminu), ne napevno (19. 11. 2026). */
  const seller = useSellerFacts()
  return (
  <Section style={{ margin: "30px 0 0" }}>
    <Text
      style={{
        fontFamily: brand.sans,
        fontSize: "13px",
        lineHeight: "20px",
        color: brand.muted,
        margin: 0,
      }}
    >
      {closing ?? ui.closing}
    </Text>
    <Text
      style={{
        fontFamily: brand.serif,
        fontStyle: "italic",
        fontSize: "19px",
        lineHeight: "26px",
        color: brand.ink,
        margin: "2px 0 0",
      }}
    >
      Family of Move
    </Text>
    <Text
      style={{
        fontFamily: brand.sans,
        fontSize: "10px",
        lineHeight: "16px",
        letterSpacing: "2px",
        textTransform: "uppercase",
        color: brand.faint,
        margin: "6px 0 0",
      }}
    >
      {sender
        ? [sender.name, sender.address].filter(Boolean).join(" · ")
        : `${seller.name || "Radek Keclík"} · ${seller.address || "Mírové náměstí 1396, 397 01 Písek"}`}
    </Text>
  </Section>
  )
}

/**
 * „Nechcete tyto e-maily? Odhlásit je jedním kliknutím" — povinný řádek
 * e-mailů z oprávněného zájmu (prosba o recenzi, pokles ceny, košík;
 * § 7 odst. 3 zákona č. 480/2004 Sb.). Odkaz staví `lib/email-optout-link.ts`;
 * bez něj (nenastavená adresa backendu) zůstane možnost odmítnout e-mailem —
 * zákon ji chce v KAŽDÉ zprávě, mrtvý odkaz ale ne.
 */
export const OptOutLine = ({ url }: { url?: string | null }) => {
  const ui = useUiCopy()
  return (
  <Text
    style={{
      fontFamily: brand.sans,
      fontSize: "12px",
      lineHeight: "18px",
      color: brand.faint,
      margin: "20px 0 0",
    }}
  >
    {ui.optOutQuestion}{" "}
    {url ? (
      <Link href={url} style={{ color: brand.muted, textDecoration: "underline" }}>
        {ui.optOutLink}
      </Link>
    ) : (
      <>
        {ui.optOutWritePrefix}{" "}
        <Link
          href={`mailto:${CONTACT_EMAIL}`}
          style={{ color: brand.muted, textDecoration: "underline" }}
        >
          {CONTACT_EMAIL}
        </Link>{" "}
        {ui.optOutWriteSuffix}
      </>
    )}
  </Text>
  )
}

/**
 * Identita prodávající a odkazy na právní dokumenty v patičce každého
 * e-mailu. Údaje jdou z právních údajů v administraci (kontext, viz
 * `EmailLegalFactsContext`) — týchž, které web dosazuje do obchodních
 * podmínek; bez nich z manifestu právních dokumentů (`lib/legal`). Chybějící
 * údaj se vynechá — do e-mailu nikdy nejde zástupný text; bez nastaveného
 * storefrontu nejsou ani odkazy (neodkazuje se naslepo).
 */
export const LegalFooter = () => {
  const ui = useUiCopy()
  const sender = React.useContext(EmailSenderContext)
  const identity = sellerIdentityLine(LEGAL_MANIFEST, useEmailLegalFacts())
  if (sender) {
    const parts = [sender.name, sender.address, sender.ico ? `IČO ${sender.ico}` : null, sender.registry]
    return (
      <Text style={{ fontFamily: brand.sans, fontSize: "11px", lineHeight: "18px", color: brand.faint, margin: "10px 0 0" }}>
        {parts.filter(Boolean).join(" · ")}
      </Text>
    )
  }
  // Odkazy vedou na česká znění — jiná nejsou (překlad právních dokumentů
  // je rozhodnutí majitele a advokáta, ne věc e-mailu).
  const links = [
    { label: ui.terms, href: legalPageUrl("obchodni-podminky") },
    { label: ui.complaints, href: legalPageUrl("reklamacni-rad") },
    { label: ui.privacy, href: legalPageUrl("ochrana-osobnich-udaju") },
  ].filter((link) => link.href)

  if (!identity && !links.length) {
    return null
  }

  return (
    <Text
      style={{
        fontFamily: brand.sans,
        fontSize: "11px",
        lineHeight: "18px",
        color: brand.faint,
        margin: "10px 0 0",
      }}
    >
      {identity ? <>{ui.seller}: {identity}</> : null}
      {identity && links.length ? <br /> : null}
      {links.map((link, index) => (
        <span key={link.href}>
          {index ? " · " : ""}
          <Link href={link.href} style={{ color: brand.muted, textDecoration: "underline" }}>
            {link.label}
          </Link>
        </span>
      ))}
      {links.length && ui.docsLanguageNote ? <> ({ui.docsLanguageNote})</> : null}
    </Text>
  )
}

/**
 * Kabát každého e-mailu: papírové pozadí, krémový list s vlasovým rámem,
 * hranaté rohy (velké plochy jsou ve storefrontu hranaté), textový wordmark
 * v hlavičce — ručně kreslené logo je SVG, které Gmail nevykreslí,
 * a serifový wordmark je tomu, jak značku sází patička webu, nejblíž.
 */
export const EmailLayout = ({
  preview,
  children,
}: {
  preview: string
  children: React.ReactNode
}) => {
  const seller = useSellerFacts()
  const sender = React.useContext(EmailSenderContext)
  const ui = useUiCopy()
  const locale = useEmailLocale()
  // Kontakt musí v patičce být vždy — nevyplněný e-mail spadne na záložní
  // adresu; telefon se bez údaje vynechá.
  const contactEmail = sender ? sender.email : seller.email || CONTACT_EMAIL
  const contactPhone = sender ? sender.phone : seller.phone
  return (
    <Html lang={locale}>
      <Head />
      <Preview>{preview}</Preview>
      {/* Holé <body>, ne <Body> z @react-email: od 0.5 balí obsah do tabulky
          a na <body> nechá jen pozadí — `margin: 0` by zmizel a klienti, kteří
          ho ctí (Apple Mail), by kolem e-mailu přidali 8 px. Takhle zůstává
          e-mail stejný jako s 0.0.26 (přesun do storefrontu, 5. 12. 2026). */}
      <body
        style={{
          backgroundColor: brand.paper,
          margin: 0,
          padding: "28px 12px",
          fontFamily: brand.sans,
        }}
      >
        <Container
          style={{
            width: "100%",
            maxWidth: "600px",
            backgroundColor: brand.cream,
            border: `1px solid ${brand.line}`,
          }}
        >
          {/* Hlavička */}
          <Section
            style={{
              padding: "32px 36px 24px",
              borderBottom: `1px solid ${brand.line}`,
            }}
          >
            <Text
              style={{
                fontFamily: brand.sans,
                fontSize: "10px",
                lineHeight: "16px",
                letterSpacing: "2.4px",
                textTransform: "uppercase",
                color: brand.faint,
                margin: 0,
              }}
            >
              {ui.workshop}
            </Text>
            <Text
              style={{
                fontFamily: brand.serif,
                fontSize: "28px",
                lineHeight: "34px",
                fontWeight: 400,
                letterSpacing: "-0.5px",
                color: brand.ink,
                margin: "8px 0 0",
              }}
            >
              Family of{" "}
              <em style={{ color: brand.olive }}>Move</em>
            </Text>
          </Section>

          {/* Obsah */}
          <Section style={{ padding: "36px 36px 40px" }}>{children}</Section>

          {/* Patička */}
          <Section
            style={{
              padding: "26px 36px 34px",
              borderTop: `1px solid ${brand.line}`,
            }}
          >
            <Text
              style={{
                fontFamily: brand.serif,
                fontStyle: "italic",
                fontSize: "15px",
                lineHeight: "23px",
                color: brand.olive,
                margin: "0 0 14px",
              }}
            >
              {ui.tagline}
            </Text>
            <Text
              style={{
                fontFamily: brand.sans,
                fontSize: "12px",
                lineHeight: "20px",
                color: brand.muted,
                margin: "0 0 4px",
              }}
            >
              {ui.needHelp}{" "}
              <Link
                href={`mailto:${contactEmail}`}
                style={{ color: brand.ink, textDecoration: "underline" }}
              >
                {contactEmail}
              </Link>
              {contactPhone ? <> · {contactPhone}</> : null}
            </Text>
            <LegalFooter />
            <Text
              style={{
                fontFamily: brand.sans,
                fontSize: "11px",
                lineHeight: "18px",
                color: brand.faint,
                margin: "10px 0 0",
              }}
            >
              © {new Date().getFullYear()} {(sender?.name || "Family of Move · Radek Keclík").replace(/\.$/, "")}.{" "}
              {ui.rights}
            </Text>
          </Section>
        </Container>
      </body>
    </Html>
  )
}
