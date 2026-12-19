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
  useEmailLegalFacts,
} from "../components/email-ui"
import { useCopy } from "../components/email-i18n"
import { LEGAL_MANIFEST, legalPageUrl, sellerIdentityLine } from "../shared/legal"
import type { Localized } from "../shared/email-locale"

/**
 * „Balík pro vás" — zásilka, která nešla přes obchod (stránka Štítky,
 * 30. 11. 2026). Chodí příjemci hned po zapsání u České pošty, má-li e-mail.
 *
 * Kromě čísla zásilky plní informační povinnost (čl. 13 a 14 GDPR): údaje se
 * nejčastěji berou po telefonu, nebo je dá někdo, kdo balík posílá jako dárek.
 * NENÍ to souhlas — mlčení souhlasem není (bod 32 odůvodnění GDPR) a souhlas
 * tu ani není potřeba (čl. 6 odst. 1 písm. b), u cizí objednávky písm. f)).
 * Právo na námitku stojí zvlášť, jak chce čl. 21 odst. 4.
 */
export interface ParcelRegisteredEmailProps {
  customerName?: string | null
  parcelCodes?: string[]
  /** „Těšínská 42, 746 01 Opava" nebo „Balíkovna Písek 1, Žižkova třída 270/2". */
  deliveryTo?: string | null
  /** „1 500 Kč"; bez dobírky prázdné. */
  codAmount?: string | null
}

export const COPY: Localized<{
  preview: string
  eyebrow: string
  title: string
  accent: string
  intro: string
  number: string
  to: string
  cod: string
  track: string
  check: string
  privacyTitle: string
  privacyIntro: string
  controller: string
  source: string
  purpose: string
  recipients: string
  period: string
  objection: string
  rights: string
  privacyLink: string
  closing: string
}> = {
  cs: {
    preview: "Číslo zásilky a informace o vašich osobních údajích.",
    eyebrow: "Zásilka · Zapsaná u České pošty",
    title: "Posíláme vám",
    accent: "balík.",
    intro:
      "zapsali jsme pro vás zásilku u České pošty. Jakmile ji pošta převezme, můžete ji sledovat pod číslem níže.",
    number: "Číslo zásilky",
    to: "Kam jde",
    cod: "Dobírka při převzetí",
    track: "Sledovat zásilku",
    check: "Pokud něco nesedí, odpovězte prosím na tento e-mail.",
    privacyTitle: "Vaše osobní údaje",
    privacyIntro:
      "Podle čl. 13 a 14 nařízení (EU) 2016/679 (GDPR) vás informujeme, jak s vašimi údaji zacházíme. Je to jen informace, nemusíte nic dělat.",
    controller: "Správce údajů",
    source:
      "Jaké údaje máme a odkud: jméno nebo firmu, doručovací adresu nebo výdejní místo, telefon, e-mail, údaje o balíku a u dobírky její částku. Dostali jsme je od vás, nejčastěji po telefonu. Pokud zásilku objednal někdo jiný, máme je od něj.",
    purpose:
      "Proč je potřebujeme: abychom vám zásilku doručili. Je to nezbytné pro splnění smlouvy (čl. 6 odst. 1 písm. b) GDPR); pokud zásilku objednal někdo jiný, je to náš oprávněný zájem ji doručit (písm. f)). Bez těchto údajů zásilku doručit nejde.",
    recipients:
      "Komu je předáváme: České poště, s.p., která zásilku doručí, a poskytovatelům e-mailu a hostingu obchodu (Resend a Railway, USA; předání se opírá o EU–US Data Privacy Framework).",
    period:
      "Jak dlouho je máme: 13 měsíců od zapsání zásilky, kvůli jejímu dohledání a reklamaci u pošty. Doklady po dobu stanovenou účetními a daňovými předpisy.",
    objection:
      "Právo vznést námitku: proti zpracování na základě oprávněného zájmu můžete kdykoli vznést námitku, stačí odpovědět na tento e-mail.",
    rights:
      "Dál máte právo na přístup ke svým údajům, na jejich opravu, výmaz, omezení zpracování a přenositelnost. Stížnost můžete podat u Úřadu pro ochranu osobních údajů (uoou.gov.cz). Automatizovaně se o vás nerozhoduje.",
    privacyLink: "Úplné zásady ochrany osobních údajů",
    closing: "S pozdravem,",
  },
  sk: {
    preview: "Číslo zásielky a informácie o vašich osobných údajoch.",
    eyebrow: "Zásielka · Zapísaná v Českej pošte",
    title: "Posielam vám",
    accent: "balík.",
    intro:
      "zapísala som pre vás zásielku v Českej pošte. Keď ju pošta prevezme, môžete ju sledovať pod číslom nižšie.",
    number: "Číslo zásielky",
    to: "Kam ide",
    cod: "Dobierka pri prevzatí",
    track: "Sledovať zásielku",
    check: "Ak niečo nesedí, odpovedzte prosím na tento e-mail.",
    privacyTitle: "Vaše osobné údaje",
    privacyIntro:
      "Podľa čl. 13 a 14 nariadenia (EÚ) 2016/679 (GDPR) vás informujem, ako s vašimi údajmi zaobchádzam. Je to len informácia, nemusíte nič robiť.",
    controller: "Prevádzkovateľ údajov",
    source:
      "Aké údaje mám a odkiaľ: meno alebo firmu, adresu doručenia alebo výdajné miesto, telefón, e-mail, údaje o balíku a pri dobierke jej sumu. Dostala som ich od vás, najčastejšie telefonicky. Ak zásielku objednal niekto iný, dal mi ich on.",
    purpose:
      "Prečo ich potrebujem: aby som vám zásielku doručila. Je to nevyhnutné na plnenie zmluvy (čl. 6 ods. 1 písm. b) GDPR); ak zásielku objednal niekto iný, je to môj oprávnený záujem ju doručiť (písm. f)). Bez týchto údajov sa zásielka doručiť nedá.",
    recipients:
      "Komu ich poskytujem: Českej pošte, s.p., ktorá zásielku doručí, a poskytovateľom e-mailu a hostingu obchodu (Resend a Railway, USA; prenos sa opiera o EU–US Data Privacy Framework).",
    period:
      "Ako dlho ich mám: 13 mesiacov od zapísania zásielky, kvôli jej dohľadaniu a reklamácii na pošte. Doklady po dobu stanovenú účtovnými a daňovými predpismi.",
    objection:
      "Právo namietať: proti spracúvaniu na základe oprávneného záujmu môžete kedykoľvek namietať, stačí odpovedať na tento e-mail.",
    rights:
      "Ďalej máte právo na prístup k svojim údajom, na ich opravu, vymazanie, obmedzenie spracúvania a prenosnosť. Sťažnosť môžete podať na dozornom úrade (uoou.gov.cz). Automatizovane sa o vás nerozhoduje.",
    privacyLink: "Úplné zásady ochrany osobných údajov",
    closing: "S pozdravom,",
  },
  pl: {
    preview: "Numer przesyłki i informacje o Państwa danych osobowych.",
    eyebrow: "Przesyłka · Zarejestrowana w Poczcie Czeskiej",
    title: "Wysyłam Państwu",
    accent: "paczkę.",
    intro:
      "zarejestrowałam dla Państwa przesyłkę w Poczcie Czeskiej. Gdy poczta ją przyjmie, można ją śledzić pod poniższym numerem.",
    number: "Numer przesyłki",
    to: "Dokąd",
    cod: "Pobranie przy odbiorze",
    track: "Śledź przesyłkę",
    check: "Jeśli coś się nie zgadza, proszę odpowiedzieć na tę wiadomość.",
    privacyTitle: "Państwa dane osobowe",
    privacyIntro:
      "Zgodnie z art. 13 i 14 rozporządzenia (UE) 2016/679 (RODO) informuję, jak przetwarzam Państwa dane. To tylko informacja, nie trzeba nic robić.",
    controller: "Administrator danych",
    source:
      "Jakie dane mam i skąd: imię i nazwisko lub firmę, adres doręczenia lub punkt odbioru, telefon, e-mail, dane paczki, a przy pobraniu jego kwotę. Otrzymałam je od Państwa, najczęściej telefonicznie. Jeśli przesyłkę zamówił ktoś inny, podał mi je on.",
    purpose:
      "Dlaczego ich potrzebuję: aby doręczyć przesyłkę. Jest to niezbędne do wykonania umowy (art. 6 ust. 1 lit. b RODO); jeśli przesyłkę zamówił ktoś inny, jest to mój prawnie uzasadniony interes (lit. f). Bez tych danych nie można doręczyć przesyłki.",
    recipients:
      "Komu je przekazuję: Poczcie Czeskiej (Česká pošta, s.p.), która doręczy przesyłkę, oraz dostawcom poczty e-mail i hostingu sklepu (Resend i Railway, USA; na podstawie EU–US Data Privacy Framework).",
    period:
      "Jak długo je przechowuję: 13 miesięcy od rejestracji przesyłki, w celu jej odnalezienia i reklamacji. Dokumenty przez okres wynikający z przepisów rachunkowych i podatkowych.",
    objection:
      "Prawo sprzeciwu: w każdej chwili można wnieść sprzeciw wobec przetwarzania na podstawie prawnie uzasadnionego interesu, wystarczy odpowiedzieć na tę wiadomość.",
    rights:
      "Mają Państwo także prawo dostępu do danych, ich sprostowania, usunięcia, ograniczenia przetwarzania i przenoszenia. Skargę można złożyć do organu nadzorczego (uoou.gov.cz). Nie stosuję zautomatyzowanego podejmowania decyzji.",
    privacyLink: "Pełna polityka prywatności",
    closing: "Z pozdrowieniami,",
  },
  de: {
    preview: "Sendungsnummer und Informationen zu Ihren personenbezogenen Daten.",
    eyebrow: "Sendung · Bei der Tschechischen Post angemeldet",
    title: "Ein Paket",
    accent: "für Sie.",
    intro:
      "ich habe für Sie eine Sendung bei der Tschechischen Post angemeldet. Sobald die Post sie übernimmt, können Sie sie unter der Nummer unten verfolgen.",
    number: "Sendungsnummer",
    to: "Zustellung an",
    cod: "Nachnahme bei Übergabe",
    track: "Sendung verfolgen",
    check: "Wenn etwas nicht stimmt, antworten Sie bitte auf diese E-Mail.",
    privacyTitle: "Ihre personenbezogenen Daten",
    privacyIntro:
      "Gemäß Art. 13 und 14 der Verordnung (EU) 2016/679 (DSGVO) informiere ich Sie, wie ich mit Ihren Daten umgehe. Dies ist nur eine Information, Sie müssen nichts tun.",
    controller: "Verantwortliche",
    source:
      "Welche Daten ich habe und woher: Name oder Firma, Lieferadresse oder Abholstelle, Telefon, E-Mail, Angaben zum Paket und bei Nachnahme deren Betrag. Ich habe sie von Ihnen, meist telefonisch. Hat jemand anderes die Sendung bestellt, hat er sie mir gegeben.",
    purpose:
      "Warum ich sie brauche: um die Sendung zuzustellen. Das ist zur Vertragserfüllung erforderlich (Art. 6 Abs. 1 lit. b DSGVO); hat jemand anderes die Sendung bestellt, ist es mein berechtigtes Interesse (lit. f). Ohne diese Daten ist keine Zustellung möglich.",
    recipients:
      "An wen ich sie weitergebe: an die Tschechische Post (Česká pošta, s.p.), die die Sendung zustellt, und an die Anbieter von E-Mail und Hosting des Shops (Resend und Railway, USA; auf Grundlage des EU–US Data Privacy Framework).",
    period:
      "Wie lange ich sie habe: 13 Monate ab Anmeldung der Sendung, für Nachforschung und Reklamation. Belege für die gesetzlich vorgeschriebene Dauer.",
    objection:
      "Widerspruchsrecht: Gegen die Verarbeitung auf Grundlage des berechtigten Interesses können Sie jederzeit Widerspruch einlegen, eine Antwort auf diese E-Mail genügt.",
    rights:
      "Sie haben außerdem das Recht auf Auskunft, Berichtigung, Löschung, Einschränkung der Verarbeitung und Datenübertragbarkeit. Eine Beschwerde können Sie bei der Aufsichtsbehörde einreichen (uoou.gov.cz). Es gibt keine automatisierten Entscheidungen.",
    privacyLink: "Vollständige Datenschutzerklärung",
    closing: "Mit freundlichen Grüßen,",
  },
  en: {
    preview: "Your tracking number and information about your personal data.",
    eyebrow: "Parcel · Registered with Czech Post",
    title: "A parcel",
    accent: "for you.",
    intro:
      "I have registered a parcel for you with Czech Post. Once the post takes it over, you can track it under the number below.",
    number: "Tracking number",
    to: "Delivery to",
    cod: "Cash on delivery",
    track: "Track the parcel",
    check: "If anything is wrong, please reply to this e-mail.",
    privacyTitle: "Your personal data",
    privacyIntro:
      "Under Articles 13 and 14 of Regulation (EU) 2016/679 (GDPR), this is how I handle your data. It is for information only, you do not need to do anything.",
    controller: "Data controller",
    source:
      "What I hold and where it came from: your name or company, delivery address or pickup point, phone, e-mail, parcel details and, for cash on delivery, its amount. You gave it to me, usually by phone. If someone else ordered the parcel, they gave it to me.",
    purpose:
      "Why I need it: to deliver the parcel. This is necessary to perform the contract (Art. 6(1)(b) GDPR); if someone else ordered the parcel, it is my legitimate interest to deliver it (point (f)). The parcel cannot be delivered without this data.",
    recipients:
      "Who receives it: Czech Post (Česká pošta, s.p.), which delivers the parcel, and the shop’s e-mail and hosting providers (Resend and Railway, USA; based on the EU–US Data Privacy Framework).",
    period:
      "How long I keep it: 13 months from registering the parcel, to trace it and make a claim with the post. Accounting documents for the period required by law.",
    objection:
      "Right to object: you may object at any time to processing based on legitimate interest, just reply to this e-mail.",
    rights:
      "You also have the right of access, rectification, erasure, restriction of processing and data portability. You can lodge a complaint with the supervisory authority (uoou.gov.cz). No automated decisions are made about you.",
    privacyLink: "Full privacy policy",
    closing: "Kind regards,",
  },
}

const tracking = (code: string) =>
  `https://www.postaonline.cz/trackandtrace/-/zasilka/cislo?parcelNumbers=${encodeURIComponent(code)}`

function ParcelRegisteredEmailComponent({ customerName, parcelCodes = [], deliveryTo, codAmount }: ParcelRegisteredEmailProps) {
  const t = useCopy(COPY)
  const identity = sellerIdentityLine(LEGAL_MANIFEST, useEmailLegalFacts())
  const privacyUrl = legalPageUrl("ochrana-osobnich-udaju")
  return (
    <EmailLayout preview={t.preview}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={customerName} />
      <P>{t.intro}</P>

      {parcelCodes.map((code) => (
        <LedgerRow
          key={code}
          label={t.number}
          strong
          value={
            <Link href={tracking(code)} style={{ color: brand.ink }}>
              {code}
            </Link>
          }
        />
      ))}
      {deliveryTo ? <LedgerRow label={t.to} value={deliveryTo} /> : null}
      {codAmount ? <LedgerRow label={t.cod} value={codAmount} strong /> : null}
      <LedgerEnd />

      {parcelCodes[0] ? (
        <ButtonRow>
          <EmailButton href={tracking(parcelCodes[0])}>{t.track}</EmailButton>
        </ButtonRow>
      ) : null}
      <P>{t.check}</P>

      <Eyebrow style={{ margin: "28px 0 10px" }}>{t.privacyTitle}</Eyebrow>
      <P small>{t.privacyIntro}</P>
      {identity ? (
        <P small>
          {t.controller}: {identity}
        </P>
      ) : null}
      <P small>{t.source}</P>
      <P small>{t.purpose}</P>
      <P small>{t.recipients}</P>
      <P small>{t.period}</P>
      <P small style={{ color: brand.ink, fontWeight: 700 }}>
        {t.objection}
      </P>
      <P small>{t.rights}</P>
      {privacyUrl ? (
        <P small>
          <Link href={privacyUrl} style={{ color: brand.clay }}>
            {t.privacyLink}
          </Link>
        </P>
      ) : null}

      <Signature closing={t.closing} />
    </EmailLayout>
  )
}

export const ParcelRegisteredEmail = (props: ParcelRegisteredEmailProps) => <ParcelRegisteredEmailComponent {...props} />

const mock: ParcelRegisteredEmailProps = {
  customerName: "Jana Nováková",
  parcelCodes: ["DR1241127819U"],
  deliveryTo: "Těšínská 42, 746 01 Opava",
  codAmount: "1 500 Kč",
}

export default () => <ParcelRegisteredEmailComponent {...mock} />
