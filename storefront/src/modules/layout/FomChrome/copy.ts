/**
 * Výchozí texty chromu = texty prototypu (01-hlavni-stranka). Prázdné Studio
 * není chyba: každý popisek položky bloku má zálohu tady.
 *
 * Bloky (všechny pod stránkou `global`, položky klíčované popiskem):
 * - `global.navigace`  — hlavička, menu, účet, spodní lišta telefonu
 *                        (`accent` = řádky svislého štítku u loga)
 * - `global.rychly-vstup` — `title` (tlačítko i nadpis), `accent.0` (poznámka),
 *                        položky `krouzky|tabory|o-nas|novinky|e-shop`
 *                        (`value` = název, `note` = podtitul), `gallery[i]` = fotka dlaždice
 * - `global.faq-lista` — lišta a šuplík FAQ
 * - `global.paticka-fom` — patička v šuplíku FAQ
 * - `global.kosik`     — šuplík košíku (sdílený blok košíku napříč webem)
 * - `global.hledani`   — hledání (`accent` = návrhy pod polem)
 * - `global.socialni-site` — seznam sítí (`label` + `value` = adresa)
 */

export const NAV = {
  tag: ["Parkour", "Komunita", "Tábory", "Tréninky", "Workshopy"],
  /* Odkazy uprostřed hlavičky (3. 12. 2026: bez Galerie a FAQ — FAQ má lištu dole). */
  "odkaz.aktivity": "Aktivity",
  "odkaz.o-nas": "O nás",
  "odkaz.aktuality": "Aktuality",
  "odkaz.e-shop": "E-shop",
  "odkaz.kontakt": "Kontakt",
  /* Staré klíče — v hlavičce už nejsou, Studio je může dál držet. */
  "odkaz.galerie": "Galerie",
  "odkaz.faq": "FAQ",
  "hledat.vzor": "Hledat produkty…",
  ucet: "Účet",
  kosik: "Košík",
  zkusebni: "1. trénink zdarma",
  "menu.nadpis": "Menu",
  "menu.aktivity": "Aktivity",
  "menu.krouzky": "Kroužky",
  "menu.tabory": "Tábory",
  "menu.o-nas": "O nás",
  "menu.aktuality": "Aktuality",
  "menu.e-shop": "E-shop",
  "menu.faq": "FAQ",
  "menu.kontakt": "Kontakt",
  "menu.galerie": "Galerie",
  "poznamka.stitek": "Rychle",
  poznamka: "Zkušební trénink je zdarma.",
  "poznamka.odkaz": "Vyber kroužek →",
  "menu.ucet": "Můj účet",
  "ucet.prihlasit": "Přihlásit se →",
  "ucet.registrace": "Registrace",
  "ucet.muj": "Můj účet",
  "ucet.objednavky": "Objednávky",
  "ucet.profil": "Profil",
  "ucet.poznamka": "Tréninky, platby, potvrzení pro pojišťovnu",
  "dok.menu": "Menu",
  "dok.aktuality": "Aktuality",
  "zpet.ucet": "Můj účet",
  "dok.hledat": "Hledat",
  "dok.vstup": "Aktivity",
  "dok.kosik": "Košík",
  "dok.ucet": "Účet",
} as const

export const SOCIALS_FALLBACK = "Instagram · Facebook · YouTube"

export const QUICK = {
  title: "Aktivity",
  note: "kam dneska?",
  tiles: [
    // Kroužky, tábory a workshopy (15. 12. 2026); každá otevře průvodce.
    { key: "krouzky", name: "Kroužky", sub: "Písek · Praha · zápis otevřen", img: "/fom/chrome/krouzky.jpg" },
    { key: "tabory", name: "Tábory", sub: "Léto 2027 · zbývá 40 míst", img: "/fom/chrome/tabory.jpg" },
    { key: "akce", name: "Workshopy", sub: "Pro veřejnost · školy · firmy", img: "/fom/home/hero/workshopy.jpg" },
  ],
} as const

export const FAQ_COPY = {
  lista: "Máš otázku?",
  "lista.text": "Tábory, kroužky, platby, bezpečnost",
  "lista.tlacitko": "FAQ",
  nadpis: "Časté otázky",
  napoveda: "Vyber otázku — odpověď se ukáže vpravo",
  "napoveda.telefon": "Vyber otázku — odpověď se ukáže níže",
  odpoved: "Odpověď",
  kontakt: "Nenašel jsi odpověď? Napiš nám",
  "kontakt.pozn": "Odpovídáme obvykle do 24 hodin.",
  vse: "Všechny otázky →",
} as const

/** Otázky z prototypu (fom-aktuality, FaqDrawer) — záloha, dokud ve Studiu žádné nejsou. [otázka, štítek, odpověď] */
export const FAQ_FALLBACK: [string, string, string][] = [
  ["Od kolika let můžu na parkour?", "Věk", "Kroužky otevíráme pro děti od 6 let. Tréninky pro dospělé nemají horní hranici — začít jde kdykoliv."],
  ["Je parkour bezpečný?", "Bezpečnost", "Nejdřív se učíme padat a dopadat. Skoky stavíme postupně, na měkkých plochách a vždy s trenérem."],
  ["Co si vzít na trénink?", "Trénink", "Pohodlné oblečení, sportovní boty s tenkou podrážkou a pití. Nic dalšího nepotřebuješ."],
  ["Jak se přihlásím na tábor?", "Tábory", "Přes formulář u konkrétního turnusu. Místo je potvrzené po zaplacení zálohy."],
  ["Můžu přijít nejdřív na zkoušku?", "Kroužky", "Ano. První trénink je zdarma, stačí napsat, na který termín dorazíš."],
  ["Kde trénujete?", "Místa", "V Praze (Letná, Holešovice) a v Písku. Přesná místa najdeš u každého kroužku."],
]

/** Patička na konci stránky (prototyp `footer.foot`). */
export const FOOTER = {
  slogan: "pohyb nás spojuje",
  popis: "Parkourová komunita, kroužky, tábory a akce pro děti i dospělé. Trénujeme od roku 2012.",
  "skupina.eshop": "E-shop",
  "skupina.pomoc": "Pomoc",
  "skupina.fom": "Family of Move",
  "skupina.stazeni": "Ke stažení",
  "eshop.mikiny": "Mikiny",
  "eshop.tricka": "Trička",
  "eshop.doplnky": "Doplňky",
  "eshop.vse": "Všechny produkty",
  "pomoc.doprava": "Doprava a platba",
  "pomoc.vraceni": "Vrácení zboží",
  "pomoc.reklamace": "Reklamace",
  "pomoc.faq": "FAQ",
  "pomoc.kontakt": "Kontakt",
  "fom.tabory": "Tábory",
  "fom.krouzky": "Kroužky",
  "fom.o-nas": "O nás",
  "fom.aktuality": "Aktuality",
  "newsletter.stitek": "Newsletter",
  "newsletter.nadpis": "Nový merch a tábory jako první.",
  "newsletter.tlacitko": "Odebírat",
  "newsletter.diky": "Díky! Potvrzení ti přišlo do e-mailu ✓",
  "newsletter.chyba": "Zkontroluj prosím e-mail a zkus to znovu.",
  "newsletter.pozn": "Max. 2× měsíčně. Odhlásit se můžeš kdykoli.",
  "pravni.podminky": "Obchodní podmínky",
  "pravni.gdpr": "Ochrana osobních údajů",
  "pravni.cookies": "Cookies",
  "pravni.nastaveni": "Nastavení cookies",
  copyright: "Family of Move z.s.",
} as const

export const CART = {
  "panel.nadpis": "Košík",
  "panel.prazdny": "V košíku zatím nic není.",
  "doprava.radek": "Do dopravy zdarma zbývá",
  "doprava.radek-splneno": "Doprava zdarma je připravená",
  "panel.celkem": "Celkem",
  "panel.pokladna": "K pokladně →",
  "panel.pokracovat": "Pokračovat v nákupu",
  "panel.odebrat": "Odebrat",
  "panel.zavrit": "Zavřít",
  "panel.ks": "ks",
  "panel.velikost": "Velikost",
  "panel.mezisoucet": "Mezisoučet",
  "panel.doprava": "Doprava",
  "panel.doprava.text": "od 79 Kč · na tréninku zdarma",
  "panel.jistota.1": "Platba kartou i převodem",
  "panel.jistota.2": "Vrácení do 14 dnů",
  "toast.pridano": "Přidáno do košíku",
} as const

export const SEARCH = {
  nadpis: "Hledat",
  vzor: "Kroužky, tábory, mikina, FAQ…",
  chips: ["kroužky Písek", "tábor 2027", "mikina", "pojišťovna"],
  "nic.veta": "Nic jsme nenašli. Zkus „tábor“ nebo „mikina“.",
  "vysledky.e-shop": "E-shop",
  doporuceno: "Z e-shopu",
  "doporuceno.vse": "Celý e-shop",
} as const

/**
 * Stránky webu pro hledání — statický rejstřík (prototyp `IDX`), cíle jsou
 * skutečné routy. `#aktivita-…` = okno aktivity, jiné `#…` = kotva úvodní
 * stránky. `keywords` jsou slova navíc,
 * podle kterých se má položka najít („písek", „pojišťovna").
 */
export const SEARCH_PAGES: { kicker: string; text: string; href: string; keywords: string }[] = [
  { kicker: "Kroužky", text: "Kroužky v Písku a 11 dalších městech", href: "#aktivita-krouzky", keywords: "kroužek krouzky písek praha trénink tréninky parkour děti" },
  { kicker: "Tábory", text: "Letní tábory 2027 — termíny a ceny", href: "#aktivita-tabory", keywords: "tábor tabor léto 2027 kemp" },
  { kicker: "Tréninky", text: "Otevřené tréninky — první zdarma", href: "#aktivita-treninky", keywords: "trénink tréninky open zkusit zdarma dospělí" },
  { kicker: "Komunita", text: "Jamy a výlety s partou", href: "#aktivita-komunita", keywords: "komunita jam jamy výlet parta" },
  { kicker: "Workshopy", text: "Naše workshopy i program na míru pro školy a firmy", href: "#aktivita-akce", keywords: "akce workshop vystoupení škola firma teambuilding poptávka" },
  { kicker: "O nás", text: "Náš tým od roku 2012", href: "#tym", keywords: "tým trenéři klan" },
  { kicker: "Galerie", text: "Fotky, čísla a recenze", href: "#proof", keywords: "fotky galerie recenze" },
  { kicker: "Aktuality", text: "Novinky, akce a články", href: "/aktuality", keywords: "novinky blog jam akce článek" },
  { kicker: "E-shop", text: "Merch — mikiny, trička, doplňky", href: "/store", keywords: "obchod mikina tričko triko kšiltovka merch" },
  { kicker: "Účet", text: "Potvrzení pro pojišťovnu, tréninky, platby", href: "/account", keywords: "pojišťovna pojistovna příspěvek potvrzení přihlášení registrace" },
  { kicker: "Kontakt", text: "Podpora a kontakt", href: "/podpora", keywords: "kontakt telefon email podpora pomoc" },
  { kicker: "Doprava", text: "Doprava a platba", href: "/doprava-a-platba", keywords: "doprava platba doručení zásilkovna" },
  { kicker: "Vrácení", text: "Odstoupení od smlouvy", href: "/odstoupeni-od-smlouvy", keywords: "vrácení vratka odstoupení reklamace" },
  { kicker: "Obchodní podmínky", text: "Smluvní podmínky e-shopu", href: "/smluvni-podminky", keywords: "podmínky vop" },
  { kicker: "GDPR", text: "Ochrana osobních údajů", href: "/ochrana-osobnich-udaju", keywords: "gdpr osobní údaje soukromí" },
  { kicker: "Cookies", text: "Používání cookies", href: "/cookies", keywords: "cookies sušenky" },
]
