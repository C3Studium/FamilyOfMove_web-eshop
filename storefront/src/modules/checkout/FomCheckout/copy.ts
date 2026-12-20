/**
 * Texty pokladny ze Studia — bloky stránky `pokladna` (getPageContentFull).
 *
 * Studio drží jen věty UI kolem kroků. V kódu zůstává všechno, co se váže
 * k objednávce: souhlasy, předsmluvní informace, tlačítko „Objednávka
 * zavazující k platbě", věty o platbě a dobírce (Texty obchodu v administraci),
 * ceny a chybové hlášky.
 *
 * Bloky a položky (label → výchozí text = prototyp 06-kosik-a-pokladna):
 *
 *   pokladna.uvod      zpet            „Zpět do košíku" (hlavička pokladny)
 *                      bezpecne        „Zabezpečená pokladna"
 *   pokladna.kroky     kontakt.otazka  „Kam ti napíšeme?"
 *                      kontakt.text    „Potvrzení a info o doručení."
 *                      adresa.nadpis   „Adresa"
 *                      adresa.firma    (úvod nákupu na firmu — výchozí z Textů obchodu)
 *                      doprava.oboci   „Způsob dopravy:"
 *                      doprava.otazka  „kam a jak ti to máme poslat?"
 *                      platba.otazka   „Jak chceš zaplatit?"
 *                      platba.pomoc    „Nevíš si rady s platbou?"
 *                      platba.napis    „Napiš nám"
 *                      platba.odpoved  „— odpovídáme do druhého dne."
 *                      souhrn.otazka   „Zkontroluj to."
 *                      souhrn.text     „Ještě nic neplatíš — objednávku odešleš tlačítkem pod souhlasy."
 *                      souhrn.poznamka „Třeba na kterém tréninku jsi…" (nápověda v poznámce)
 *   pokladna.souhrn    nadpis          „Objednávka"
 *                      upravit         „Upravit"
 *                      vraceni         „Vrácení do 14 dnů od převzetí" (jen bez zakázky)
 *                      doprava         „Doprava a platba — lhůty a ceny"
 *   pokladna.prazdno   prazdno.nadpis  „Košík je prázdný"
 *                      prazdno.text    „Zatím kolem něj lítá jen moucha."
 *                      prazdno.zpet    „Zpět do e-shopu"
 */
export const POKLADNA_BLOCKS = {
  uvod: "pokladna.uvod",
  kroky: "pokladna.kroky",
  souhrn: "pokladna.souhrn",
  prazdno: "pokladna.prazdno",
} as const

export const DEFAULTS = {
  zpet: "Zpět do košíku",
  bezpecne: "Zabezpečená pokladna",
  "kontakt.otazka": "Kam ti napíšeme?",
  "kontakt.text": "Potvrzení a info o doručení.",
  "adresa.nadpis": "Adresa",
  "doprava.oboci": "Způsob dopravy:",
  "doprava.otazka": "kam a jak ti to máme poslat?",
  "platba.otazka": "Jak chceš zaplatit?",
  "platba.pomoc": "Nevíš si rady s platbou?",
  "platba.napis": "Napiš nám",
  "platba.odpoved": "— odpovídáme do druhého dne.",
  "souhrn.otazka": "Zkontroluj to.",
  "souhrn.text": "Ještě nic neplatíš — objednávku odešleš tlačítkem pod souhlasy.",
  "souhrn.poznamka": "Třeba na kterém tréninku jsi…",
  nadpis: "Objednávka",
  upravit: "Upravit",
  vraceni: "Vrácení do 14 dnů od převzetí",
  doprava: "Doprava a platba — lhůty a ceny",
  "prazdno.nadpis": "Košík je prázdný",
  "prazdno.text": "Zatím kolem něj lítá jen moucha.",
  "prazdno.zpet": "Zpět do e-shopu",
} as const

export type CopyKey = keyof typeof DEFAULTS
