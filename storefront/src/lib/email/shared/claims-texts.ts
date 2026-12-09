import type { Localized } from "./email-locale"

/**
 * KOPIE textů z `backend/src/lib/claims/constants.ts`, které čtou šablony
 * (5. 12. 2026 — e-maily se vykreslují ve storefrontu). Měnit v obou.
 */

/**
 * Formulář České pošty „Reklamace poškození" (PDF) a pokyny k němu.
 *
 * NIKAM SE NEODKAZUJÍ a nemají. Ověřeno 3. 11. 2026 přímo z toho souboru
 * (patička 09/2024): platí výslovně pro „Balík Do ruky nad 30 kg a Balíkovna
 * plus nad 30 kg". Zásilka takovou hmotnost nemá, takže by to byl
 * formulář k něčemu jinému. Pro běžnou zásilku Česká pošta formulář ke
 * stažení nevydává — reklamace se podává u přepážky nebo elektronicky.
 *
 * Konstanty zůstávají jako zámek: testy e-mailů ověřují, že ani jeden text
 * tyhle adresy neobsahuje. Kdo je sem vrátí, rozsvítí test.
 */
export const CP_CLAIM_FORM_URL =
  "https://www.ceskaposta.cz/documents/d/guest/formular-reklamace-pdf?download=true"
export const CP_CLAIM_GUIDE_URL =
  "https://www.ceskaposta.cz/documents/d/guest/pokyny-pro-podani-reklamace-pri-poskozeni?download=true"

/**
 * Věta zákazníkovi u „Balík dorazil poškozený".
 *
 * ## Rozhodnutí majitelky (4. 11. 2026)
 *
 * Poškozená krabice jde za dopravcem — zabaleno je dobře, a co se s obalem
 * stalo po cestě, uznává a platí Česká pošta. Zákazník se s tím tedy obrací
 * na poštu, a není to jen pohodlnější cesta: náhradu za poškozenou zásilku
 * vyplácí ČP ADRESÁTOVI, takže ji za něj nikdo jiný uplatnit nemůže
 * (reklamační podmínky ČP). Rozbitý výrobek v nepoškozené krabici je naše
 * věc a řeší se reklamací u nás.
 *
 * ## Co ve větě zůstává a proč
 *
 * Reklamační řád, čl. 5 (vydané znění od 3. 11. 2026) říká, že poškození při
 * přepravě je vada při převzetí, reklamuje se U NÁS a žádná lhůta dopravce
 * zákazníka nezavazuje. Dokud tohle znění platí, nesmí věta tvrdit, že se na
 * nás obrátit nemůže — proto končí tím, že jeho reklamaci vyřídíme, i když
 * na poště neuspěje. Udělat z pošty jedinou cestu znamená nové znění
 * reklamačního řádu, ne jinou větu v e-mailu.
 *
 * Dřívější podoba („vy kvůli tomu nikam chodit ani nic podávat nemusíte",
 * právní audit §4.1) měla jednu nechtěnou cenu: dvoudenní lhůta pošty
 * propadla, než se k zásilce kdokoli dostal, a náhradu pak nedostal nikdo.
 */
export const CARRIER_DAMAGE_CUSTOMER_TEXT =
  "Poškozený obal je škoda dopravce: nahlaste prosím zásilku na kterékoli poště, nejlépe do dvou pracovních dnů od převzetí — náhradu Česká pošta vyplácí adresátovi, tedy vám. Vezměte s sebou zásilku i s obalem a výplní, nebo aspoň fotky obalu a zboží. Napište prosím i nám; pokud vám na poště reklamaci nepřijmou, vyřídíme ji my — vaše práva u nás na dopravci nezávisí."

/**
 * Táž věta v jazyce zákazníka (e-mail „žádost přijata", lib/email-locale).
 * Tady, a ne v šabloně, ať čeština zůstane jedna — sdílí ji i protokol.
 */
export const CARRIER_DAMAGE_CUSTOMER_TEXTS: Localized<string> = {
  cs: CARRIER_DAMAGE_CUSTOMER_TEXT,
  sk: "Poškodený obal je škoda dopravcu: nahláste, prosím, zásielku na ktorejkoľvek pošte, najlepšie do dvoch pracovných dní od prevzatia — náhradu Česká pošta vypláca adresátovi, teda vám. Vezmite s sebou zásielku aj s obalom a výplňou, alebo aspoň fotky obalu a tovaru. Napíšte, prosím, aj nám; ak vám na pošte reklamáciu neprijmú, vyriešime ju my — vaše práva u nás od dopravcu nezávisia.",
  pl: "Uszkodzone opakowanie to szkoda przewoźnika: prosimy zgłosić przesyłkę na dowolnej poczcie, najlepiej w ciągu dwóch dni roboczych od odbioru — odszkodowanie Poczta Czeska wypłaca adresatowi, czyli Państwu. Prosimy zabrać przesyłkę razem z opakowaniem i wypełnieniem, albo przynajmniej zdjęcia opakowania i towaru. Prosimy napisać również do nas; jeśli poczta nie przyjmie reklamacji, rozpatrzymy ją my — Państwa prawa u nas nie zależą od przewoźnika.",
  de: "Eine beschädigte Verpackung ist ein Schaden des Frachtführers: Melden Sie die Sendung bitte in einer beliebigen Postfiliale, am besten innerhalb von zwei Werktagen nach der Übernahme – die Tschechische Post zahlt die Entschädigung an den Empfänger, also an Sie. Bringen Sie die Sendung samt Verpackung und Füllmaterial mit, oder zumindest Fotos von Verpackung und Ware. Schreiben Sie bitte auch uns; nimmt die Post die Reklamation nicht an, bearbeiten wir sie – Ihre Rechte uns gegenüber hängen nicht vom Frachtführer ab.",
  en: "Damaged packaging is the carrier's liability: please report the parcel at any post office, ideally within two working days of receipt — Česká pošta pays the compensation to the addressee, that is to you. Take the parcel with its box and packing material, or at least photos of the packaging and the goods. Please write to us as well; if the post office turns the claim down, we will handle it — your rights with us do not depend on the carrier.",
}
