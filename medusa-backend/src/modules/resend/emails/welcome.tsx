import {
  ButtonRow,
  EmailButton,
  EmailH1,
  EmailLayout,
  Eyebrow,
  Greeting,
  Note,
  P,
  Signature,
} from "../components/email-ui"
import { storeLink } from "../../../lib/storefront-url"
import { useCopy } from "../components/email-i18n"
import type { Localized } from "../../../lib/email-locale"

interface WelcomeEmailProps {
  customerName?: string;
}

/** Texty po jazycích (lib/email-locale) — čeština je původní znění. */
export const COPY: Localized<{
  preview: string
  eyebrow: string
  title: string
  accent: string
  thanks: string
  about: string
  note: string
  browse: string
  why: string
}> = {
  cs: {
    preview: "Účet máte hotový. Pár slov od mě, než se porozhlédnete.",
    eyebrow: "Váš účet",
    title: "Vítejte v",
    accent: "Demo Shop",
    thanks:
      "děkuji, že jste si u mě založili účet. Objednávky, adresy i oblíbené kousky teď najdete na jednom místě.",
    about:
      "Děkujeme za registraci. Tady napište pár vět o obchodě — kdo za ním stojí a co v něm zákazník najde.",
    note: "Každý kousek je trochu jiný než ten na fotce — tak to u ruční práce chodí.",
    browse: "Prohlédnout nabídku",
    why: "Tento e-mail vám posílám, protože jste si vytvořili účet na eshop.example.",
  },
  sk: {
    preview: "Účet máte hotový. Pár slov odo mňa, kým sa porozhliadnete.",
    eyebrow: "Váš účet",
    title: "Vitajte v",
    accent: "Demo Shop",
    thanks:
      "ďakujem, že ste si u mňa založili účet. Objednávky, adresy aj obľúbené kúsky teraz nájdete na jednom mieste.",
    about:
      "Ďakujeme za registráciu. Sem napíšte pár viet o obchode.",
    note: "Každý kúsok je trochu iný ako ten na fotke — tak to pri ručnej práci chodí.",
    browse: "Pozrieť ponuku",
    why: "Tento e-mail vám posielam, pretože ste si vytvorili účet na eshop.example.",
  },
  pl: {
    preview: "Konto jest gotowe. Kilka słów ode mnie, zanim się Państwo rozejrzą.",
    eyebrow: "Państwa konto",
    title: "Witamy w",
    accent: "Demo Shop",
    thanks:
      "Dziękuję za założenie konta. Zamówienia, adresy i ulubione egzemplarze znajdą Państwo teraz w jednym miejscu.",
    about:
      "Dziękujemy za rejestrację. Tutaj proszę wpisać kilka zdań o sklepie.",
    note: "Każdy egzemplarz jest trochę inny niż ten na zdjęciu — tak to już jest z ręczną pracą.",
    browse: "Zobacz ofertę",
    why: "Wysyłam tę wiadomość, ponieważ założyli Państwo konto na eshop.example.",
  },
  de: {
    preview: "Ihr Konto ist eingerichtet. Ein paar Worte von mir, bevor Sie sich umsehen.",
    eyebrow: "Ihr Konto",
    title: "Willkommen im",
    accent: "Demo Shop",
    thanks:
      "vielen Dank, dass Sie bei mir ein Konto angelegt haben. Bestellungen, Adressen und Lieblingsstücke finden Sie jetzt an einem Ort.",
    about:
      "Danke für die Registrierung. Hier stehen ein paar Sätze über den Shop.",
    note: "Jedes Stück sieht ein wenig anders aus als auf dem Foto – so ist das bei Handarbeit.",
    browse: "Zum Angebot",
    why: "Sie erhalten diese E-Mail, weil Sie ein Konto auf eshop.example angelegt haben.",
  },
  en: {
    preview: "Your account is ready. A few words from me before you have a look around.",
    eyebrow: "Your account",
    title: "Welcome to",
    accent: "Demo Shop",
    thanks:
      "Thank you for creating an account with me. Your orders, addresses and favourite pieces are now all in one place.",
    about:
      "Thank you for registering. Write a few sentences about the shop here.",
    note: "Every piece looks a little different from the photo — that's the nature of handmade work.",
    browse: "Browse the shop",
    why: "You're receiving this e-mail because you created an account at eshop.example.",
  },
}

function WelcomeEmailComponent({ customerName }: WelcomeEmailProps) {
  const t = useCopy(COPY)
  const shopUrl = storeLink()
  return (
    <EmailLayout preview={t.preview}>
      <Eyebrow>{t.eyebrow}</Eyebrow>
      <EmailH1 accent={t.accent}>{t.title}</EmailH1>

      <Greeting name={customerName} />
      <P>{t.thanks}</P>
      <P>{t.about}</P>

      <Note tone="olive">{t.note}</Note>

      {shopUrl ? (
        <ButtonRow>
          <EmailButton href={shopUrl}>{t.browse}</EmailButton>
        </ButtonRow>
      ) : null}

      <P small>{t.why}</P>
      <Signature />
    </EmailLayout>
  );
}

export const WelcomeEmail = (props: WelcomeEmailProps) => (
  <WelcomeEmailComponent {...props} />
);

// Mock data for preview/development
const mockWelcome: WelcomeEmailProps = {
  customerName: "Vážený zákazník",
};

export default () => <WelcomeEmailComponent {...mockWelcome} />;
