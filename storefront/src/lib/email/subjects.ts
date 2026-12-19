import type { EmailLocale } from "./shared/email-locale"

/**
 * Předměty zákaznických e-mailů ve slovenštině, polštině, němčině a angličtině.
 *
 * Čeština zůstává v `getTemplateSubject` v provideru (tam je i komentář,
 * proč který předmět zní, jak zní — např. „Zakázka je ve výrobě" musí
 * začínat přesně tak, protože se na něj odvolávají obchodní podmínky).
 * Tady jsou jen překlady; šablona, která tu chybí, jde česky — to platí
 * záměrně pro e-maily majitelce (oznámení, souhrny), pozvánku do
 * administrace a kurzy, které se prodávají jen na /cz.
 *
 * Předmět poslaný v `data.subject` má přednost i tady — odesílatel, který
 * ho skládá, ho musí skládat v jazyce zákazníka (`pick` z `lib/email-locale`).
 */
export const LOCALIZED_SUBJECTS: Record<string, Record<Exclude<EmailLocale, "cs">, string>> = {
  "order-placed": {
    sk: "Objednávku mám, ďakujem",
    pl: "Zamówienie dotarło, dziękuję",
    de: "Ihre Bestellung ist da – vielen Dank",
    en: "Order received — thank you",
  },
  "password-reset": {
    sk: "Nové heslo — odkaz platí 15 minút",
    pl: "Nowe hasło — link jest ważny 15 minut",
    de: "Neues Passwort – der Link gilt 15 Minuten",
    en: "Your new password — the link is valid for 15 minutes",
  },
  "email-verification": {
    sk: "Potvrďte svoju e-mailovú adresu",
    pl: "Prosimy o potwierdzenie adresu e-mail",
    de: "Bitte bestätigen Sie Ihre E-Mail-Adresse",
    en: "Please confirm your e-mail address",
  },
  "variant-restock": {
    sk: "Váš obľúbený kúsok je späť na sklade",
    pl: "Ulubiony egzemplarz znów jest dostępny",
    de: "Ihr Lieblingsstück ist wieder vorrätig",
    en: "Your favourite piece is back in stock",
  },
  "abandoned-cart": {
    sk: "Nezabudli ste na niečo?",
    pl: "Czy czegoś Państwo nie zapomnieli?",
    de: "Haben Sie etwas vergessen?",
    en: "Did you forget something?",
  },
  "payment-received": {
    sk: "Platba dorazila, ďakujem",
    pl: "Płatność dotarła, dziękuję",
    de: "Ihre Zahlung ist angekommen – vielen Dank",
    en: "Your payment has arrived — thank you",
  },
  "payment-failed": {
    sk: "Platba neprešla — skúste to, prosím, znova",
    pl: "Płatność nie przeszła — proszę spróbować ponownie",
    de: "Die Zahlung hat nicht geklappt – bitte versuchen Sie es noch einmal",
    en: "Your payment didn't go through — please try again",
  },
  "payment-pending": {
    sk: "Prosím o doplatok za vašu zákazku",
    pl: "Prośba o dopłatę za zamówienie indywidualne",
    de: "Bitte um die Restzahlung für Ihre Auftragsarbeit",
    en: "Balance payment for your commission",
  },
  "payment-refunded": {
    sk: "Vraciam vám peniaze",
    pl: "Zwracam Państwu pieniądze",
    de: "Ich erstatte Ihnen den Betrag",
    en: "I'm refunding your money",
  },
  "order-shipment": {
    sk: "Objednávka je na ceste k vám",
    pl: "Zamówienie jest już w drodze",
    de: "Ihre Bestellung ist unterwegs",
    en: "Your order is on its way",
  },
  "order-cancelled": {
    sk: "Vaša objednávka je zrušená",
    pl: "Zamówienie zostało anulowane",
    de: "Ihre Bestellung wurde storniert",
    en: "Your order has been cancelled",
  },
  "order-processing": {
    sk: "Zákazka je vo výrobe — pustila som sa do nej",
    pl: "Zamówienie indywidualne jest w realizacji — zaczęłam pracę",
    de: "Ihre Auftragsarbeit ist in Arbeit – ich habe damit begonnen",
    en: "Your commission is in production — I've made a start",
  },
  "production-started": {
    sk: "Zákazka je vo výrobe — pustila som sa do nej",
    pl: "Zamówienie indywidualne jest w realizacji — zaczęłam pracę",
    de: "Ihre Auftragsarbeit ist in Arbeit – ich habe damit begonnen",
    en: "Your commission is in production — I've made a start",
  },
  "commission-cancelled": {
    sk: "Zákazka je zrušená — ako je to s peniazmi",
    pl: "Zamówienie indywidualne anulowane — co z pieniędzmi",
    de: "Auftragsarbeit storniert – so geht es mit dem Geld weiter",
    en: "Your commission has been cancelled — what happens to your money",
  },
  "commission-confirmed": {
    sk: "Zadanie vašej zákazky je potvrdené",
    pl: "Szczegóły zamówienia indywidualnego są potwierdzone",
    de: "Die Vorgaben für Ihre Auftragsarbeit sind bestätigt",
    en: "The brief for your commission is confirmed",
  },
  "order-preparing": {
    sk: "Vašu objednávku práve balím",
    pl: "Właśnie pakuję Państwa zamówienie",
    de: "Ich packe gerade Ihre Bestellung",
    en: "I'm packing your order right now",
  },
  "order-edited": {
    sk: "Úpravu objednávky mám uloženú",
    pl: "Zmiana zamówienia została zapisana",
    de: "Die Änderung Ihrer Bestellung ist gespeichert",
    en: "The change to your order is saved",
  },
  "order-ready": {
    sk: "Zabalené, čaká už len na prepravcu",
    pl: "Zapakowane, czeka już tylko na kuriera",
    de: "Verpackt – wartet nur noch auf den Versand",
    en: "All packed — just waiting for the courier",
  },
  "commission-completed": {
    sk: "Vaša zákazka je hotová",
    pl: "Zamówienie indywidualne jest gotowe",
    de: "Ihre Auftragsarbeit ist fertig",
    en: "Your commission is finished",
  },
  "order-refunded": {
    sk: "Peniaze sú na ceste späť k vám",
    pl: "Pieniądze są już w drodze do Państwa",
    de: "Ihr Geld ist auf dem Weg zurück zu Ihnen",
    en: "Your money is on its way back to you",
  },
  "order-review": {
    sk: "Ako sa vám s ním žije?",
    pl: "Jak się sprawdza w Państwa domu?",
    de: "Wie gefällt es Ihnen?",
    en: "How are you getting on with it?",
  },
  "order-ready-pickup": {
    sk: "Objednávka na vás čaká v dielni",
    pl: "Zamówienie czeka na Państwa w pracowni",
    de: "Ihre Bestellung wartet in der Werkstatt auf Sie",
    en: "Your order is waiting for you at the studio",
  },
  "order-delivered": {
    sk: "Kúsky sú u vás — ďakujem",
    pl: "Produkty jest już u Państwa — dziękuję",
    de: "Ihre Stücke sind bei Ihnen – vielen Dank",
    en: "Your pieces have arrived — thank you",
  },
  "order-delayed": {
    sk: "Ospravedlňujem sa, objednávka sa oneskorí",
    pl: "Przepraszam, zamówienie się opóźni",
    de: "Es tut mir leid – Ihre Bestellung verzögert sich",
    en: "I'm sorry, your order will be delayed",
  },
  welcome: {
    sk: "Vitajte v Family of Move",
    pl: "Witamy w Keramickiej Zahradzie",
    de: "Willkommen in der Family of Move",
    en: "Welcome to Family of Move",
  },
  "account-deleted": {
    sk: "Váš účet som zmazala",
    pl: "Konto zostało usunięte",
    de: "Ihr Konto wurde gelöscht",
    en: "I've deleted your account",
  },
  "return-approved": {
    sk: "Vašu žiadosť som schválila",
    pl: "Państwa wniosek został zaakceptowany",
    de: "Ihre Anfrage ist genehmigt",
    en: "I've approved your request",
  },
  "newsletter-signup": {
    sk: "Novinky z dielne — potvrďte, prosím, odber",
    pl: "Nowości z pracowni — prosimy potwierdzić subskrypcję",
    de: "Neuigkeiten aus der Werkstatt – bitte bestätigen Sie Ihr Abo",
    en: "News from the studio — please confirm your subscription",
  },
  "newsletter-unsubscribe": {
    sk: "Odhlásenie z noviniek je hotové",
    pl: "Wypisanie z newslettera zakończone",
    de: "Sie sind vom Newsletter abgemeldet",
    en: "You've been unsubscribed from the newsletter",
  },
  "newsletter-welcome": {
    sk: "Odber noviniek je potvrdený — ďakujem",
    pl: "Subskrypcja potwierdzona — dziękuję",
    de: "Ihr Newsletter-Abo ist bestätigt – vielen Dank",
    en: "Your subscription is confirmed — thank you",
  },
  "refund-request": {
    sk: "Vašu žiadosť som prijala",
    pl: "Państwa zgłoszenie dotarło",
    de: "Ihre Anfrage ist bei mir eingegangen",
    en: "I've received your request",
  },
  "return-rejected": {
    sk: "Žiadosti bohužiaľ nemôžem vyhovieť",
    pl: "Niestety nie mogę uwzględnić zgłoszenia",
    de: "Ihrer Anfrage kann ich leider nicht entsprechen",
    en: "Unfortunately, I can't grant your request",
  },
  "return-received": {
    sk: "Tovar ku mne dorazil",
    pl: "Towar do mnie dotarł",
    de: "Die Ware ist bei mir angekommen",
    en: "Your parcel has reached me",
  },
  "return-resolved": {
    sk: "Potvrdenie o vybavení",
    pl: "Potwierdzenie rozpatrzenia",
    de: "Bestätigung der Erledigung",
    en: "Confirmation that your request has been settled",
  },
  "price-drop": {
    sk: "Obľúbený kúsok má nižšiu cenu",
    pl: "Ulubiony egzemplarz jest tańszy",
    de: "Ihr Lieblingsstück ist jetzt günstiger",
    en: "Your favourite piece now costs less",
  },
  "invoice-issued": {
    sk: "Faktúra k vašej objednávke",
    pl: "Faktura do Państwa zamówienia",
    de: "Rechnung zu Ihrer Bestellung",
    en: "The invoice for your order",
  },
  "contract-resent": {
    sk: "Potvrdenie zmluvy k vašej objednávke",
    pl: "Potwierdzenie umowy do Państwa zamówienia",
    de: "Vertragsbestätigung zu Ihrer Bestellung",
    en: "Contract confirmation for your order",
  },
  "parcel-registered": {
    sk: "Posielam vám balík — číslo zásielky",
    pl: "Wysyłam Państwu paczkę — numer przesyłki",
    de: "Ein Paket für Sie — Sendungsnummer",
    en: "A parcel for you — tracking number",
  },
  "review-hidden": {
    sk: "Vaša recenzia v e-shope nie je — dôvod",
    pl: "Państwa opinia nie jest widoczna — powód",
    de: "Ihre Bewertung ist nicht sichtbar — Grund",
    en: "Your review is not shown — the reason",
  },
  "account-inactive": {
    sk: "Váš účet tri roky nikto nepoužil — zrušíme ho",
    pl: "Państwa konto nie było używane od trzech lat — usuniemy je",
    de: "Ihr Konto wurde drei Jahre nicht genutzt — wir löschen es",
    en: "Your account has not been used for three years — we will close it",
  },
  "withdrawal-received": {
    sk: "Potvrdenie prijatia oznámenia o odstúpení od zmluvy",
    pl: "Potwierdzenie otrzymania oświadczenia o odstąpieniu od umowy",
    de: "Bestätigung des Eingangs Ihrer Widerrufserklärung",
    en: "Confirmation of receipt of your notice of withdrawal",
  },
  "contact-received": {
    sk: "Vaša správa dorazila — ozvem sa do dvoch pracovných dní",
    pl: "Państwa wiadomość dotarła — odezwę się w ciągu dwóch dni roboczych",
    de: "Ihre Nachricht ist angekommen – ich melde mich innerhalb von zwei Werktagen",
    en: "Your message has arrived — I'll reply within two working days",
  },
  "commission-inquiry-received": {
    sk: "Ďakujem za dopyt — ozvem sa s ponukou",
    pl: "Dziękuję za zapytanie — odezwę się z ofertą",
    de: "Danke für Ihre Anfrage – ich melde mich mit einem Angebot",
    en: "Thank you for your enquiry — I'll be in touch with an offer",
  },
  "gift-voucher": {
    sk: "Darčekový poukaz do Family of Move",
    pl: "Bon podarunkowy do Family of Move",
    de: "Geschenkgutschein für die Family of Move",
    en: "A gift voucher for Family of Move",
  },
  "gift-voucher-payment": {
    sk: "Darčekový poukaz — odkaz na zaplatenie",
    pl: "Bon podarunkowy — link do płatności",
    de: "Geschenkgutschein – Link zur Zahlung",
    en: "Gift voucher — your payment link",
  },
  "loyalty-code": {
    sk: "Malé poďakovanie — zľavový kód len pre vás",
    pl: "Małe podziękowanie — kod rabatowy tylko dla Państwa",
    de: "Ein kleines Dankeschön – Ihr persönlicher Rabattcode",
    en: "A small thank-you — a discount code just for you",
  },
  "commission-price-agreed": {
    sk: "Dohodnutá cena za vašu zákazku",
    pl: "Uzgodniona cena zamówienia indywidualnego",
    de: "Der vereinbarte Preis für Ihre Auftragsarbeit",
    en: "The agreed price for your commission",
  },
  "surcharge-notice": {
    sk: "K vašej zákazke pribudol príplatok",
    pl: "Do zamówienia indywidualnego doszła dopłata",
    de: "Zu Ihrer Auftragsarbeit kommt ein Aufpreis hinzu",
    en: "A surcharge has been added to your commission",
  },
  "surcharge-confirmed": {
    sk: "Príplatok k zákazke — ako sme sa dohodli",
    pl: "Dopłata do zamówienia — tak jak się umówiliśmy",
    de: "Aufpreis für Ihre Auftragsarbeit – wie besprochen",
    en: "The surcharge for your commission — as we agreed",
  },
  "commission-message": {
    sk: "Správa z dielne k vašej zákazke",
    pl: "Wiadomość z pracowni w sprawie zamówienia",
    de: "Nachricht aus der Werkstatt zu Ihrer Auftragsarbeit",
    en: "A message from the studio about your commission",
  },
}

/** Přeložený předmět, nebo `null` (pak platí český z provideru). */
export const localizedSubject = (
  template: string,
  locale: EmailLocale | null | undefined
): string | null => {
  if (!locale || locale === "cs") return null
  return LOCALIZED_SUBJECTS[template]?.[locale] ?? null
}

/**
 * Český předmět každé šablony — přesunuto ze `getTemplateSubject` Resend
 * provideru v backendu (5. 12. 2026), znění beze změny. Předmět v
 * `data.subject` i vlastní znění z administrace (`texts.subject`) mají
 * přednost (`render.ts`).
 */
export const DEFAULT_SUBJECTS_CS: Record<string, string> = {
  "order-placed": "Objednávku máme, děkujeme",
  "user-invited": "Pozvánka do administrace Family of Move",
  "password-reset": "Nové heslo — odkaz platí 15 minut",
  "email-verification": "Potvrďte svou e-mailovou adresu",
  "variant-restock": "Váš oblíbený kousek je zpátky skladem",
  "abandoned-cart": "Zapomněli jste na něco?",
  "merchant-notification": "Upozornění z e-shopu",
  "merchant-daily-summary": "Denní souhrn",
  "merchant-weekly-summary": "Týdenní souhrn",
  // §16 subjects, verbatim.
  "payment-received": "Platba dorazila, děkujeme",
  "payment-failed": "Platba neprošla — zkuste to prosím znovu",
  // The one send site is the made-to-order balance request — the subject
  // says what is wanted, not a vague „odkaz k platbě".
  "payment-pending": "Prosím o doplatek za vaši zakázku",
  "payment-refunded": "Vracíme vám peníze",
  "order-shipment": "Objednávka je na cestě k vám",
  "order-cancelled": "Vaše objednávka je zrušená",
  // OP čl. IX a FAQ jmenují tento e-mail „Zakázka je ve výrobě“ — předmět
  // tak musí začínat, od něj běží lhůta a nevratnost zálohy (Z3).
  "order-processing": "Zakázka je ve výrobě — pustili jsme se do ní",
  // Z3: zahájení výroby platí od tohoto e-mailu — předmět říká přímo, co se stalo.
  "production-started": "Zakázka je ve výrobě — pustili jsme se do ní",
  "commission-cancelled": "Zakázka je zrušená — jak je to s penězi",
  "commission-confirmed": "Zadání vaší zakázky je potvrzené",
  "order-preparing": "Vaši objednávku právě balíme",
  "order-edited": "Úpravu objednávky máme uloženou",
  "order-ready": "Zabaleno, čeká jen na dopravce",
  "commission-completed": "Vaše zakázka je hotová",
  "order-refunded": "Peníze jsou na cestě zpět k vám",
  "order-review": "Jak jste s nákupem spokojení?",
  // Personal pickup at the atelier — nothing was posted, so no „zásilka".
  "order-ready-pickup": "Objednávka na vás čeká k vyzvednutí",
  // Sent on the personal-pickup handover (delivery.created) — the
  // customer just carried the objects home themselves.
  "order-delivered": "Objednávka je u vás — děkujeme",
  "order-delayed": "Omlouváme se, objednávka se zdrží",
  "welcome": "Vítejte v Family of Move",
  "account-deleted": "Váš účet jsme smazali",
  "return-approved": "Vaši žádost jsme schválili",
  "newsletter-signup": "Novinky z Family of Move — potvrďte prosím odběr",
  "newsletter-unsubscribe": "Odhlášení z novinek je hotové",
  "newsletter-welcome": "Odběr novinek je potvrzený — děkujeme",
  "promotional": "Zboží za nižší cenu",
  "bundle-published": "Nový balíček v e-shopu",
  // Výchozí; intake posílá předmět podle druhu v `data.subject`
  // („Reklamaci jsme přijali" / „Odstoupení od smlouvy jsme přijali").
  "refund-request": "Vaši žádost jsme přijali",
  "return-rejected": "Žádosti bohužel nemůžeme vyhovět",
  "return-received": "Zboží k nám dorazilo",
  "return-resolved": "Potvrzení o vyřízení",
  "price-drop": "Oblíbený kousek má nižší cenu",
  "invoice-issued": "Faktura k vaší objednávce",
  "contract-resent": "Potvrzení smlouvy k vaší objednávce",
  // Výchozí; potvrzení posílá předmět podle stavu v `data.subject` (course-emails.ts).
  "course-reservation-confirmed": "Rezervace kurzu",
  "course-term-cancelled": "Termín kurzu se ruší — omlouváme se",
  "course-payment-expired": "Rezervace kurzu vypršela — platba nedorazila",
  "course-reminder": "Připomínka: kurz už za pár dní",
  "course-waitlist-spot": "Na kurzu je volné místo",
  "course-reservation-cancelled": "Rezervace kurzu je zrušená",
  // Výchozí; odesílatel posílá předmět podle stavu v `data.subject`.
  "course-request": "Žádost o místo na kurzu",
  // Výchozí; rozeslání posílá předmět (vlastní nebo s názvem kurzu) v `data.subject`.
  "course-message": "Zpráva ke kurzu",
  // Výchozí; backend posílá předmět z textů aktivit v `data.subject`.
  "activity-message": "Zpráva z Family of Move",
  "commission-inquiry-received": "Děkujeme za poptávku — ozveme se s nabídkou",
  "contact-received": "Vaše zpráva dorazila — ozveme se do dvou pracovních dnů",
  "withdrawal-received": "Potvrzení přijetí oznámení o odstoupení od smlouvy",
  "account-inactive": "Váš účet tři roky nikdo nepoužil — zrušíme ho",
  "review-hidden": "Vaše recenze v e-shopu není — důvod",
  "parcel-registered": "Posíláme vám balík — číslo zásilky",
  "gift-voucher": "Dárkový poukaz do Family of Move",
  "gift-voucher-payment": "Dárkový poukaz — odkaz k zaplacení",
  "commission-price-agreed": "Domluvená cena za vaši zakázku",
  "loyalty-code": "Malé poděkování — slevový kód jen pro vás",
  "surcharge-notice": "K vaší zakázce přibyl příplatek",
  "surcharge-confirmed": "Příplatek k zakázce — jak jsme se domluvili",
  "commission-message": "Zpráva k vaší zakázce",
}

/** Předmět, když šablona žádný nemá. */
export const FALLBACK_SUBJECT = "Zpráva z Family of Move"

/** Výchozí předmět v jazyce e-mailu: překlad, jinak čeština, jinak obecný. */
export const defaultSubject = (template: string, locale?: EmailLocale | null): string =>
  localizedSubject(template, locale) ?? DEFAULT_SUBJECTS_CS[template] ?? FALLBACK_SUBJECT
