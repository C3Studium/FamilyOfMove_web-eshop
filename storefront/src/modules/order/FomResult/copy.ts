/*
 * Výchozí texty stránek výsledku = prototyp 06-kosik-a-pokladna (#potvrzeno,
 * #ceka, #zamitnuto, #zruseno). Studio je přepisuje položkami bloků
 * `objednavka.<stav>` (label → value, u kroků i `note`). Věty, které nesou
 * právní nebo platební význam („nic jsme nestrhli", „znovu neplaťte",
 * obnovování stránky…), jsou dál v administraci › Texty obchodu.
 */

/** objednavka.potvrzeno — title „Díky, {jmeno}!" */
export const CONFIRMED = {
  title: "Díky, {jmeno}!",
  "title.bez-jmena": "Díky!",
  mk: "objednávka je",
  "mk.hl": "naše",
  stitek: "Objednávka přijata ✓",
  "krok.1": "Potvrzení v e-mailu",
  "krok.1.text": "Právě letí na {email}.",
  "krok.2": "Balíme",
  "krok.2.text": "Do 2 pracovních dnů, ručně a s poznámkou.",
  "krok.2-zakazka": "Vyrábíme",
  "krok.2-zakazka.text": "Jakmile začneme, napíšeme ti — stav uvidíš i tady.",
  "krok.3": "Doručení",
  "krok.3.text": "Zásilka půjde {kam}, obvykle 1–2 dny.",
  "krok.3-odber": "Předání na tréninku",
  "krok.3-odber.text": "Domluvíme se e-mailem, kdy a kde.",
  tlacitko: "Zpět do e-shopu",
  odkaz: "Moje objednávky",
} as const

/** objednavka.ceka — objednávka existuje, čeká se na banku. */
export const PENDING = {
  title: "Skoro hotovo",
  mk: "ještě",
  "mk.hl": "převod",
  stitek: "Čeká na platbu ⏳",
  "krok.1": "Převod",
  "krok.1.text": "Banka ho ještě nepotvrdila.",
  "krok.2": "Platba dorazí",
  "krok.2.text": "Napíšeme ti, že je zaplaceno.",
  "krok.3": "Balíme a posíláme",
  "krok.3.text": "Do 2 pracovních dnů od platby.",
  tlacitko: "Zpět do e-shopu",
  odkaz: "Moje objednávky",
} as const

/** objednavka.zruseno — platba neprošla / zrušená / nedokončená na bráně. */
export const CANCELED = {
  title: "Platba zrušena",
  "title.nedokoncena": "Ještě není zaplaceno",
  mk: "v pohodě,",
  "mk.hl": "nic se nestalo",
  stitek: "Platební brána zavřena",
  "stitek.text": "Objednávka nebyla odeslána",
  "stitek.nedokoncena": "Platba nedokončena",
  "tipy.uvod": "Když platba neprošla, nejčastěji pomůže:",
  "tip.1": "Limit karty",
  "tip.1.text": "Zkontroluj limit pro platby na internetu v bankovní aplikaci.",
  "tip.2": "Potvrzení 3D Secure",
  "tip.2.text": "Platbu je potřeba schválit v aplikaci banky do 5 minut.",
  "tip.3": "Jiná metoda",
  "tip.3.text": "Apple / Google Pay nebo převod obvykle projdou hned.",
  tlacitko: "Vrátit se k platbě",
  kosik: "Upravit košík",
  obchod: "Zpět do e-shopu",
  pomoc: "Pořád nic?",
  "pomoc.odkaz": "Napiš nám",
  "pomoc.konec": "— vyřešíme to s tebou.",
} as const

/** objednavka.overujeme — návrat z brány, objednávka se ukládá. */
export const VERIFYING = {
  title: "Platbu máme",
  mk: "ještě ji",
  "mk.hl": "dokončujeme",
  stitek: "Ověřujeme platbu",
} as const

/** objednavka.pomoc — okénko s kontaktem pod potvrzením. */
export const HELP = {
  title: "Potřebuješ s něčím pomoct?",
  headline: "Ozvi se.",
} as const

export const kus = (n: number) => (n === 1 ? "kus" : n >= 2 && n <= 4 ? "kusy" : "kusů")
