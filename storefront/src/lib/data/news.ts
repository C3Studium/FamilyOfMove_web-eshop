import "server-only"

import { draftMode } from "next/headers"
import { readerFor, stringValue } from "@c3studium/valecms/server/site"

/**
 * Aktuality (blog) — články ze Studia (typ `aktualita`, 10. 12. 2026: přenesené
 * z familyofmove.cz). Dokud ve Studiu není jediný článek, platí ukázky níž
 * (`POSTS`, prototyp 03-blog-clanek).
 *
 * Původní poznámka k ukázkám:
 *
 * Blog ještě nemá zdroj (Studio ani backend). Stránky `/aktuality`
 * a `/aktuality/<slug>` čtou jen přes funkce níž — `listNews`, `getNews`,
 * `relatedNews` — a ty jsou schválně asynchronní a jen pro server. Až vznikne
 * typ dokumentu ve Studiu (nebo jiný zdroj), vymění se jen pole `POSTS` za
 * čtení z CMS; tvar `NewsPost` a podpisy funkcí zůstanou, komponenty se
 * nemění.
 *
 * HTML v `lede` / `paragraph` (a v `text` položek) je důvěryhodné — píšeme
 * ho tady my. Zdroj z CMS ho musí čistit stejně jako ostatní bohatý text
 * (povolené jen `<b>`, `<i>`, `<a href>`). Vnitřní odkazy se píší bez země
 * (`/store?k=tricka`); stránka článku jim zemi doplní.
 *
 * Fotky leží v `public/fom/aktuality/` (z prototypu 03-blog-clanek) a ve
 * fotkách úvodní stránky `public/fom/home/**` — žádné vnější adresy.
 */

export type NewsCategory = { slug: string; label: string }

export type NewsImage = {
  url: string
  alt: string
  /** Popisek pod fotkou („Junior, Písek · roll po přeskoku"). */
  caption?: string
  /** Krátký štítek popisku verzálkami („Foto 02"). */
  label?: string
}

/** Piktogramy čtyř fází rollu (perem), viz `modules/blog/Article/pictograms`. */
export type NewsPictogram = "drep" | "ruce" | "rameno" | "beh"

export type NewsBlock =
  /** Úvodní odstavec s iniciálou. */
  | { type: "lede"; html: string }
  | { type: "paragraph"; html: string }
  /**
   * Mezititulek. `id` = kotva (`#proc`), `toc` = krátký název v obsahu
   * („V článku"), `kicker` = ručně psaný řádek nad ním.
   */
  | { type: "heading"; id: string; text: string; kicker?: string; toc?: string }
  /** Citát: `text` + zvýrazněný druhý řádek `highlight`. */
  | { type: "quote"; text: string; highlight?: string; cite?: string }
  /** Jedna fotka, nebo dvojice (druhá natočená). `wide` = přesah přes sloupec textu. */
  | { type: "image"; images: NewsImage[]; wide?: boolean }
  /** Seznam: `bullet` = čárkovaný seznam, `mistakes` = chyby s červeným křížkem. */
  | { type: "list"; style: "bullet" | "mistakes"; items: { title?: string; text: string }[] }
  /** Číslované kroky v kartičkách (2 × 2), volitelně s piktogramem. */
  | { type: "steps"; items: { title: string; text: string; pictogram?: NewsPictogram }[] }
  /** Odškrtávací lístek („Zkus doma") — stav si pamatuje prohlížeč. */
  | { type: "checklist"; title?: string; items: { title: string; text: string }[]; note?: string }

export type NewsPost = {
  slug: string
  title: string
  /** Řádky velkého nadpisu článku; bez nich se nadpis rozdělí sám. */
  titleLines?: string[]
  /** Ručně psaný podtitulek pod nadpisem; `highlight` = podtržené slovo. */
  subtitle?: { text: string; highlight?: string }
  /** Krátký výtah — karta ve výpisu, popis pro vyhledávače. */
  perex: string
  category: NewsCategory
  tags?: string[]
  /** ISO 8601, datum vydání. */
  date: string
  readMinutes: number
  author: { name: string; role?: string; avatar?: string; bio?: string }
  /** `note` = lístek s páskou přes roh úvodní fotky. */
  cover: { url: string; alt: string; note?: string }
  /** Akce (jam, závody): karta ve výpisu dostane datum, místo a „Přihlásit se". */
  event?: { start: string; place: string }
  /** Lístky po straně článku (jen široká obrazovka). */
  asideNotes?: { label: string; text: string }[]
  /** Výzva na konci článku; bez ní platí blok `aktuality.clanek-cta`. */
  cta?: { title: string; text: string; label?: string; href?: string }
  body: NewsBlock[]
}

/* ------------------------------------------------------------ kategorie -- */

export const NEWS_CATEGORIES = {
  trenink: { slug: "trenink", label: "Trénink" },
  tabory: { slug: "tabory", label: "Tábory" },
  workshopy: { slug: "workshopy", label: "Workshopy" },
  komunita: { slug: "komunita", label: "Komunita" },
  zavody: { slug: "zavody", label: "Závody" },
  eshop: { slug: "eshop", label: "E-shop" },
  tym: { slug: "tym", label: "Tým" },
  krouzky: { slug: "krouzky", label: "Kroužky" },
} satisfies Record<string, NewsCategory>

const C = NEWS_CATEGORIES

const A = "/fom/aktuality/"

const MATYAS = {
  name: "Matyáš Král",
  role: "hlavní trenér · trénuje od 2012",
  avatar: `${A}coach.jpg`,
  bio: "Vede juniorskou skupinu v Písku a stará se o to, aby všichni nováčci uměli nejdřív dopadnout, a až potom skákat.",
}
const EMA = {
  name: "Ema Dvořáková",
  role: "trenérka · kroužky a školy",
  bio: "Začala trénovat ve třiceti a dnes vede kroužky v Písku a workshopy pro školy. Věří, že na parkour není nikdo moc starý ani moc opatrný.",
}
const REDAKCE = {
  name: "Redakce FoM",
  role: "tým Family of Move",
  bio: "Píšeme o tom, co se u nás děje — tréninky, tábory, akce a lidi kolem nich.",
}

/* --------------------------------------------------------------- články -- */

const POSTS: NewsPost[] = [
  {
    slug: "proc-padat-spravne-zaklady-roll",
    title: "Proč padat správně: základy roll",
    titleLines: ["Proč padat", "správně:", "základy roll"],
    subtitle: { text: "pád je dovednost, ne nehoda", highlight: "dovednost" },
    perex: "Kotoul je první dovednost, kterou trénujeme. Proč a jak.",
    category: C.trenink,
    tags: ["roll", "dopad", "začátečníci", "bezpečnost", "junior"],
    date: "2026-11-24T09:00:00+01:00",
    readMinutes: 6,
    author: MATYAS,
    cover: {
      url: `${A}jump.jpg`,
      alt: "Traceur ve vzduchu nad betonovou zdí",
      note: "dopad začíná už ve vzduchu ↓",
    },
    asideNotes: [
      {
        label: "Pro rodiče",
        text: "Roll je první věc, kterou se děti u nás učí. Dřív, než vylezou na jakoukoli zeď.",
      },
      { label: "Pomůcky", text: "Žíněnka nebo tráva. Na beton až když roll sedí na obě strany." },
    ],
    cta: {
      title: "Chceš to zkusit s námi?",
      text: "První trénink je zdarma. Roll tě naučíme hned na začátku.",
    },
    body: [
      {
        type: "lede",
        html: "Nejdůležitější pohyb v parkouru není salto ani skok přes zeď. Je to <b>kotoul přes rameno</b> — roll. Kdo umí dobře padat, skáče odvážněji, trénuje déle a zraní se méně. Proto ho u nás učíme hned první den.",
      },
      { type: "heading", id: "proc", toc: "Proč padat", kicker: "nejdřív teorie, krátce", text: "Proč padat" },
      {
        type: "paragraph",
        html: "Při dopadu z výšky jde do kolen a kotníků obrovská síla. Roll ji přemění na pohyb dopředu — místo jedné rány do nohou se energie rozloží po zádech a ty se odvalíš dál.",
      },
      {
        type: "paragraph",
        html: "Neděláme kotoul přes hlavu jako ve školní tělocvičně. Roll jde <b>šikmo přes jedno rameno na opačný bok</b>, hlava a páteř se země vůbec nedotknou.",
      },
      {
        type: "quote",
        text: "Nejdřív se naučíš spadnout.",
        highlight: "Pak už se nebojíš skočit.",
        cite: "Matyáš Král",
      },
      { type: "heading", id: "kroky", toc: "4 kroky", kicker: "z dřepu, na měkkém", text: "4 kroky k rollu" },
      {
        type: "paragraph",
        html: "Začínej vždycky na trávě, žíněnce nebo koberci. Každou stranu zvlášť — většina lidí má jednu „svou“, trénuj obě.",
      },
      {
        type: "steps",
        items: [
          {
            title: "Začni z dřepu",
            text: "Podřep, váha na špičkách, ruce před sebou. Nízko u země se roll učí nejlíp — žádná výška, žádný strach.",
            pictogram: "drep",
          },
          {
            title: "Ruce do trojúhelníku",
            text: "Polož ruce na zem šikmo před sebe, prsty k sobě. Hlavu otoč od ramene, přes které půjdeš — brada ke druhému rameni.",
            pictogram: "ruce",
          },
          {
            title: "Přes rameno, ne přes hlavu",
            text: "Odvaluj se z ramene šikmo přes záda na opačný bok. Záda jsou kulatá jako kolo, žádné hrany.",
            pictogram: "rameno",
          },
          {
            title: "Ven do běhu",
            text: "Kotoul doběhne až na nohy. Vstaň rovnou do kroku nebo běhu — roll není konec pohybu, ale jeho pokračování.",
            pictogram: "beh",
          },
        ],
      },
      {
        type: "image",
        wide: true,
        images: [
          {
            url: `${A}training.jpg`,
            alt: "Trénink skoku přes překážku",
            label: "Foto 02",
            caption: "Junior, Písek · roll po přeskoku",
          },
          {
            url: `${A}crew.jpg`,
            alt: "Skupina kluků v mikinách FoM",
            label: "Foto 03",
            caption: "Nejdřív dopady, pak triky",
          },
        ],
      },
      { type: "heading", id: "chyby", toc: "Chyby", kicker: "tohle vidíme nejčastěji", text: "Chyby" },
      {
        type: "list",
        style: "mistakes",
        items: [
          { title: "Kotoul přes hlavu", text: "Hlava a krk nesou váhu — přesně tomu se roll vyhýbá. Otoč hlavu stranou." },
          { title: "Rovná záda", text: "Hranatá záda narazí. Stáhni bradu, zakulať se." },
          { title: "Ruce na plocho dopředu", text: "Zápěstí to schytají. Ruce jsou jen vodítko, ne brzda." },
          {
            title: "Zastavení na konci",
            text: "Celý smysl je pokračovat. Když skončíš na zemi, energie šla do tebe.",
          },
        ],
      },
      { type: "heading", id: "doma", toc: "Zkus doma", kicker: "10 minut denně", text: "Zkus doma" },
      { type: "paragraph", html: "Tři cviky, které připraví záda a hlavu. Odškrtávej — uložíme ti to." },
      {
        type: "checklist",
        items: [
          { title: "Kolébka na zádech", text: "zakulacená záda, 3 × 10" },
          { title: "Roll z kleku na měkkém", text: "koberec nebo tráva, 2 × 5 na každou stranu" },
          { title: "Roll z dřepu do stoje", text: "jen když první dva sedí, 2 × 5" },
        ],
        note: "Na měkké podložce. Bolí-li krk nebo záda, přestaň a ukaž to trenérovi.",
      },
    ],
  },

  {
    slug: "zimni-jam-v-hale-pisek",
    title: "Zimní jam v hale: přijď si zaskákat",
    subtitle: { text: "venku mrzne, uvnitř se skáče", highlight: "skáče" },
    perex: "Otevřený jam pro všechny úrovně, trenéři na místě. Vstup zdarma, stačí přezůvky a pití.",
    category: C.komunita,
    tags: ["jam", "komunita", "Písek", "zima"],
    date: "2026-11-18T18:00:00+01:00",
    readMinutes: 2,
    author: REDAKCE,
    cover: { url: `${A}crew.jpg`, alt: "Tři kluci v mikinách FoM zezadu, ruce kolem ramen" },
    event: { start: "2026-12-13T14:00:00+01:00", place: "Písek · Sportovní hala" },
    cta: {
      title: "Dorazíš?",
      text: "Dej nám vědět předem — ať víme, kolik připravit žíněnek a překážek.",
      label: "Přihlásit se",
      href: "/podpora",
    },
    body: [
      {
        type: "lede",
        html: "Venku je tma ve čtyři a lavičky na sídlišti namrzlé. Proto jam stěhujeme dovnitř: <b>v sobotu 13. prosince od 14:00</b> otevíráme sportovní halu v Písku pro všechny, kdo chtějí skákat — naše kroužky, kamarády i lidi, kteří u nás ještě nikdy nebyli.",
      },
      { type: "heading", id: "program", toc: "Program", kicker: "odpoledne v hale", text: "Program" },
      {
        type: "list",
        style: "bullet",
        items: [
          { title: "14:00", text: "společná rozcvička a hry na zahřátí" },
          { title: "14:30", text: "volné skákání — trať z beden, žíněnek a palet, trenéři na každém stanovišti" },
          { title: "16:00", text: "jam challenge: jedna trať, tři pokusy, hlasuje publikum" },
          { title: "17:30", text: "konec, úklid a fotka všech" },
        ],
      },
      {
        type: "paragraph",
        html: "Úroveň nehraje roli. Začátečníci dostanou vlastní kout s nízkými překážkami, pokročilí si můžou postavit trať po svém. Mladší deseti let přijďte s rodičem.",
      },
      {
        type: "quote",
        text: "Jam není závod.",
        highlight: "Je to trénink, kde se všichni znají.",
        cite: "Ema Dvořáková",
      },
      { type: "heading", id: "s-sebou", toc: "Co s sebou", kicker: "nic složitého", text: "Co si vzít" },
      {
        type: "paragraph",
        html: "Pohodlné oblečení, čisté boty do haly s tenkou podrážkou a pití. Šatny jsou otevřené od 13:30. Vstup je zdarma, příspěvek na halu dobrovolný.",
      },
    ],
  },

  {
    slug: "letni-tabory-2027-spoustime-prihlasky",
    title: "Letní tábory 2027: spouštíme přihlášky",
    subtitle: { text: "šest týdnů léta, jedna parta", highlight: "parta" },
    perex: "Šest turnusů, nové místo u Písku a víc času na lezení a flow. Přihlášky jsou otevřené.",
    category: C.tabory,
    tags: ["tábory", "léto 2027", "Písek", "přihlášky"],
    date: "2026-11-12T10:00:00+01:00",
    readMinutes: 4,
    author: REDAKCE,
    cover: {
      url: `${A}camp.jpg`,
      alt: "Děti s batohy na cestě do hor při západu slunce",
      note: "uvidíme se v létě ↓",
    },
    asideNotes: [
      { label: "Pro rodiče", text: "Na každém turnusu je zdravotník a jeden trenér na šest dětí." },
      { label: "Příspěvek", text: "Potvrzení pro pojišťovnu nebo zaměstnavatele vystavíme na počkání." },
    ],
    cta: {
      title: "Chceš jet s námi?",
      text: "Napiš nám, který turnus tě láká — pošleme přihlášku a všechno, co k ní potřebuješ.",
      label: "Chci přihlášku",
      href: "/podpora",
    },
    body: [
      {
        type: "lede",
        html: "Je listopad, venku mrzne — a my už myslíme na léto. <b>Přihlášky na tábory 2027 jsou otevřené.</b> Letos poprvé i s novým místem u Písku, kde máme vlastní louku, kus lesa a halu pro případ deště.",
      },
      { type: "heading", id: "terminy", toc: "Turnusy", kicker: "šest týdnů léta", text: "Turnusy a termíny" },
      {
        type: "list",
        style: "bullet",
        items: [
          { title: "4.–10. 7. · Písek, Nový Dvůr", text: "8–12 let · začátečníci i pokročilí" },
          { title: "11.–17. 7. · Písek, Nový Dvůr", text: "12–15 let · víc flow a lezení" },
          { title: "18.–24. 7. · Sázava", text: "8–12 let · klasický stanový tábor" },
          { title: "25.–31. 7. · Sázava", text: "12–17 let · freerun a natáčení videa" },
          { title: "9.–13. 8. · Praha", text: "6–10 let · příměstský, každý den domů" },
          { title: "15.–21. 8. · Písek, Nový Dvůr", text: "rodiče s dětmi · úplně nový turnus" },
        ],
      },
      { type: "heading", id: "novinky", toc: "Co je nového", kicker: "louka, les, hala", text: "Co je nového" },
      {
        type: "paragraph",
        html: "Nový Dvůr u Písku je bývalý statek, který jsme přes podzim uklidili a postavili na louce trať z palet a beden. Když prší, přesuneme se do haly o dvě minuty dál. Spí se v pokojích po šesti, vaří místní kuchařka.",
      },
      {
        type: "paragraph",
        html: "Na Sázavě zůstává to, co máte rádi: stany, oheň, řeka a celodenní výlet na skály. Starší turnus si letos natočí vlastní video — kameru a střih učí náš Víťa.",
      },
      {
        type: "quote",
        text: "Tábor není kroužek na týden.",
        highlight: "Je to týden, na který se nezapomíná.",
        cite: "Ema Dvořáková",
      },
      { type: "heading", id: "prihlaska", toc: "Přihláška", kicker: "tři kroky", text: "Jak se přihlásit" },
      {
        type: "paragraph",
        html: "Vyber turnus, vyplň přihlášku a pošli zálohu. <b>Místo je potvrzené po zaplacení zálohy</b>, zbytek doplatíš do konce dubna. Kapacita je 24 dětí na turnus — loni byly první tři týdny plné ještě před Vánoci.",
      },
      {
        type: "paragraph",
        html: "Máš otázku k termínům, dopravě nebo stravě? Napiš nám přes <a href=\"/podpora\">podporu</a>, odpovídáme obvykle do druhého dne.",
      },
    ],
  },

  {
    slug: "workshopy-pro-skoly-jaro-2027",
    title: "Workshopy pro školy: bezpečné padání a první skoky",
    subtitle: { text: "tělocvik, jaký si děti pamatují", highlight: "pamatují" },
    perex: "Dopolední blok pro 2. stupeň: bezpečné padání, první skoky a hodně smíchu. Na jaro 2027 máme volné termíny.",
    category: C.workshopy,
    tags: ["školy", "workshop", "bezpečnost", "2. stupeň"],
    date: "2026-10-29T08:30:00+01:00",
    readMinutes: 3,
    author: EMA,
    cover: { url: "/fom/home/sluzby/workshop.jpg", alt: "Skok přes betonovou zeď, vedle žlutý tah štětcem" },
    cta: {
      title: "Chcete nás na škole?",
      text: "Napište nám termín a počet tříd. Program upravíme podle tělocvičny i věku dětí.",
      label: "Domluvit workshop",
      href: "/podpora",
    },
    body: [
      {
        type: "lede",
        html: "Parkour na škole neznamená skákat ze střechy tělocvičny. Znamená to <b>naučit děti padat, odhadnout vlastní sílu a věřit si</b> — a k tomu stačí žíněnky, švédská bedna a devadesát minut.",
      },
      { type: "heading", id: "program", toc: "Program", kicker: "90 minut, žádná teorie navíc", text: "Jak workshop probíhá" },
      {
        type: "steps",
        items: [
          { title: "Rozcvička a hry", text: "Honičky na čtyřech, rovnováha na lavičce. Za deset minut se smějí i ti, kdo tělocvik nemají rádi." },
          { title: "Dopady a roll", text: "Nejdřív padat, potom skákat. Každé dítě si vyzkouší měkký dopad a kotoul přes rameno." },
          { title: "Přesné skoky", text: "Skok z místa na čáru, pak na lavičku. Učíme odhad a kontrolu, ne výšku." },
          { title: "Mini trať", text: "Na konci postavíme trať z nářadí tělocvičny a každý ji projde svým tempem." },
        ],
      },
      { type: "heading", id: "pro-koho", toc: "Pro koho", kicker: "6. až 9. třída", text: "Pro koho to je" },
      {
        type: "paragraph",
        html: "Workshop je pro celou třídu, ne pro sportovce. Program vedou dva trenéři, učitel zůstává u toho. Na jedno dopoledne zvládneme dvě třídy po sobě.",
      },
      {
        type: "quote",
        text: "Nejvíc mě baví ti, kdo začnou se založenýma rukama.",
        highlight: "Na konci chtějí trať ještě jednou.",
        cite: "Ema Dvořáková",
      },
      { type: "heading", id: "objednavka", toc: "Objednávka", kicker: "jaro 2027", text: "Jak si nás objednat" },
      {
        type: "paragraph",
        html: "Na březen až červen 2027 máme volná úterý a čtvrtky v Praze i v jižních Čechách. Napište nám přes <a href=\"/podpora\">podporu</a> — pošleme nabídku a seznam toho, co má být v tělocvičně připravené.",
      },
    ],
  },

  {
    slug: "fom-cup-2026-vysledky",
    title: "FoM Cup 2026: výsledky a nejlepší momenty",
    subtitle: { text: "64 závodníků, jeden déšť", highlight: "déšť" },
    perex: "Speed a style ve třech kategoriích, 64 závodníků a jedna průtrž mračen. Tady jsou výsledky.",
    category: C.zavody,
    tags: ["závody", "FoM Cup", "výsledky", "Holešovice"],
    date: "2026-10-15T12:00:00+02:00",
    readMinutes: 5,
    author: REDAKCE,
    cover: { url: "/fom/home/aktivity/akce.jpg", alt: "Silueta traceura ve výskoku proti večerní obloze" },
    body: [
      {
        type: "lede",
        html: "Čtvrtý ročník FoM Cupu v Holešovicích byl zatím největší: <b>64 závodníků ze sedmi měst</b>, tři kategorie a hodina deště přesně uprostřed finále. Trať vydržela, závodníci taky.",
      },
      { type: "heading", id: "speed", toc: "Speed", kicker: "na čas, bez chyby", text: "Speed" },
      {
        type: "list",
        style: "bullet",
        items: [
          { title: "Junioři do 15 let", text: "1. Tomáš Beneš (FoM Písek) 24,8 s · 2. Adam Horák (Brno) 25,3 s · 3. Lucie Malá (FoM Praha) 26,1 s" },
          { title: "Open", text: "1. Jakub Novotný (Praha) 19,6 s · 2. David Šimek (Plzeň) 19,9 s · 3. Ondřej Král (FoM Písek) 20,4 s" },
        ],
      },
      { type: "heading", id: "style", toc: "Style", kicker: "70 sekund na trati", text: "Style" },
      {
        type: "list",
        style: "bullet",
        items: [
          { title: "Junioři do 15 let", text: "1. Lucie Malá (FoM Praha) · 2. Tomáš Beneš (FoM Písek) · 3. Matěj Dvořák (Tábor)" },
          { title: "Open", text: "1. Filip Vacek (Ostrava) · 2. Jakub Novotný (Praha) · 3. Kristýna Holá (Brno)" },
        ],
      },
      {
        type: "quote",
        text: "Když začalo pršet, nikdo neodešel.",
        highlight: "Diváci drželi deštníky nad tratí.",
        cite: "Matyáš Král",
      },
      { type: "heading", id: "momenty", toc: "Momenty", kicker: "co si pamatujeme", text: "Nejlepší momenty" },
      {
        type: "paragraph",
        html: "Lucie Malá vyhrála style juniorů s jízdou, ve které ani jednou nezastavila — a o týden dřív přitom měla sádru na zápěstí. Filip Vacek v openu dal na mokré trati kong přes celou bednu a dopadl do rollu přesně tak, jak to učíme první den.",
      },
      {
        type: "paragraph",
        html: "Díky všem dobrovolníkům, rozhodčím a sousedům z Holešovic, kteří nám půjčili elektřinu. Fotky z celého dne najdete na našem Instagramu, příští ročník chystáme na začátek října 2027.",
      },
    ],
  },

  {
    slug: "nova-kolekce-tricka-a-mikiny",
    title: "Nová kolekce: trička a mikiny na zimu",
    subtitle: { text: "oblečení, ve kterém se dá skákat", highlight: "skákat" },
    perex: "Tři nové potisky, černá mikina s kapucí a trička, ve kterých se dá trénovat. Kreslil je náš tým.",
    category: C.eshop,
    tags: ["e-shop", "merch", "mikiny", "trička"],
    date: "2026-10-02T09:00:00+02:00",
    readMinutes: 2,
    author: REDAKCE,
    cover: { url: "/fom/home/eshop/s2.jpg", alt: "Traceur ve výskoku v tričku s potiskem FoM" },
    cta: {
      title: "Mrkni do e-shopu",
      text: "Celá kolekce je skladem ve všech velikostech, dokud vydrží.",
      label: "Do e-shopu",
      href: "/store",
    },
    body: [
      {
        type: "lede",
        html: "Merch začal jako pár triček pro trenéry. Dnes v něm chodí půlka kroužků — a tak jsme na zimu nakreslili <b>tři nové potisky</b> a konečně udělali mikinu, ve které se dá i trénovat.",
      },
      { type: "heading", id: "co-je-nove", toc: "Co je nového", kicker: "tři potisky, jedna mikina", text: "Co je nového" },
      {
        type: "list",
        style: "bullet",
        items: [
          { title: "Mikina Černá", text: "kapuce, kapsa na zip, volný střih do pohybu" },
          { title: "Tričko Camp", text: "kresba z loňského tábora na Sázavě" },
          { title: "Tričko Grafika", text: "potisk přes celá záda, kreslil Kecka" },
          { title: "Snapback", text: "vyšívané logo, nastavitelný" },
        ],
      },
      {
        type: "paragraph",
        html: "Všechno najdeš v <a href=\"/store\">e-shopu</a>, mikiny v kategorii <a href=\"/store?k=mikiny\">Mikiny</a>, trička v <a href=\"/store?k=tricka\">Trička</a>. Velikosti jsou unisex; když si nevíš rady, tabulka velikostí je u každého výrobku.",
      },
      {
        type: "paragraph",
        html: "Výdělek z merche jde na vybavení — letos z něj byly nové žíněnky do haly v Písku.",
      },
    ],
  },

  {
    slug: "hledame-trenery-a-trenerky",
    title: "Hledáme trenéry a trenérky do Prahy a Písku",
    subtitle: { text: "nemusíš umět salto", highlight: "salto" },
    perex: "Rosteme a potřebujeme posily. Nemusíš umět salto — hledáme lidi, kteří umí vysvětlit pohyb a dávat pozor.",
    category: C.tym,
    tags: ["tým", "nábor", "trenéři", "Praha", "Písek"],
    date: "2026-09-18T16:00:00+02:00",
    readMinutes: 3,
    author: MATYAS,
    cover: { url: "/fom/home/tym/p1.jpg", alt: "Traceur nakračuje na zeď před žlutou plochou" },
    cta: {
      title: "Ozvi se nám",
      text: "Napiš pár vět o sobě a kdy můžeš. Na první trénink přijdeš jako host.",
      label: "Napsat nám",
      href: "/podpora",
    },
    body: [
      {
        type: "lede",
        html: "Od září trénuje v kroužcích přes 120 dětí a na jaře otevíráme další skupiny. <b>Hledáme trenéry a trenérky</b> do Prahy (Letná, Holešovice) a do Písku — na pár hodin týdně, ne na celý život.",
      },
      { type: "heading", id: "koho", toc: "Koho hledáme", kicker: "spíš lidi než akrobaty", text: "Koho hledáme" },
      {
        type: "list",
        style: "bullet",
        items: [
          { text: "trénuješ parkour, gymnastiku nebo jiný pohybový sport aspoň dva roky" },
          { text: "umíš být s dětmi trpělivý a říct jim „ne“, když je to potřeba" },
          { text: "máš čas aspoň jedno odpoledne v týdnu, ideálně celý školní rok" },
          { text: "je ti aspoň 18 let (asistenti od 16)" },
        ],
      },
      { type: "heading", id: "nabizime", toc: "Co nabízíme", kicker: "a co od nás dostaneš", text: "Co nabízíme" },
      {
        type: "list",
        style: "bullet",
        items: [
          { text: "zaškolení: první měsíc trénuješ ve dvojici se zkušeným trenérem" },
          { text: "kurz první pomoci a trenérskou licenci, kterou zaplatíme" },
          { text: "odměnu za každý trénink a merch, ve kterém se dá skákat" },
          { text: "partu, se kterou jezdíš na tábory, jamy a závody" },
        ],
      },
      {
        type: "quote",
        text: "Dobrý trenér nemusí skákat nejvýš.",
        highlight: "Musí vidět, kdo se bojí.",
        cite: "Matyáš Král",
      },
      { type: "heading", id: "jak", toc: "Jak se přihlásit", kicker: "bez životopisu", text: "Jak se přihlásit" },
      {
        type: "paragraph",
        html: "Napiš nám přes <a href=\"/podpora\">podporu</a> pár vět o sobě, kde trénuješ a kdy máš čas. Pozveme tě na trénink jako hosta — uvidíš, jak to u nás chodí, a my uvidíme tebe.",
      },
    ],
  },

  {
    slug: "krouzky-od-zari-nove-misto-v-pisku",
    title: "Kroužky od září: nové místo v Písku a skupina pro dospělé",
    titleLines: ["Kroužky od září:", "nové místo", "a dospělí"],
    subtitle: { text: "nikdy není pozdě začít", highlight: "začít" },
    perex: "Trénujeme i v nové hale u řeky a otevíráme první skupinu pro dospělé. První trénink je zdarma.",
    category: C.krouzky,
    tags: ["kroužky", "Písek", "Praha", "dospělí", "rozvrh"],
    date: "2026-08-27T10:00:00+02:00",
    readMinutes: 3,
    author: EMA,
    cover: { url: `${A}kid.jpg`, alt: "Usměvavý kluk na venkovním tréninku" },
    body: [
      {
        type: "lede",
        html: "Nový školní rok, nový rozvrh. <b>V Písku se stěhujeme do haly u řeky</b>, kde je místo na pořádnou trať, a poprvé otevíráme skupinu pro dospělé — pro rodiče, kteří léta koukali od zdi, i pro všechny ostatní.",
      },
      { type: "heading", id: "rozvrh", toc: "Rozvrh", kicker: "od 8. září", text: "Rozvrh" },
      {
        type: "list",
        style: "bullet",
        items: [
          { title: "Praha · Letná", text: "pondělí a středa 16:30 · 6–10 let" },
          { title: "Praha · Holešovice", text: "úterý a čtvrtek 17:00 · 11–15 let" },
          { title: "Písek · hala u řeky", text: "pondělí a čtvrtek 16:00 · 6–12 let" },
          { title: "Písek · hala u řeky", text: "středa 18:30 · dospělí, bez horní hranice" },
        ],
      },
      {
        type: "quote",
        text: "Nikdy není pozdě.",
        highlight: "Ve třiceti se začíná stejně jako v šesti.",
        cite: "Ema Dvořáková",
      },
      { type: "heading", id: "zkusebni", toc: "Zkušební trénink", kicker: "zdarma, bez závazku", text: "Zkušební trénink" },
      {
        type: "paragraph",
        html: "Na první trénink můžeš přijít zdarma. Stačí napsat, na který termín dorazíš, a vzít si pohodlné oblečení, boty s tenkou podrážkou a pití. Přihlášku na celé pololetí vyplníš až potom, když se ti u nás líbí.",
      },
      {
        type: "paragraph",
        html: "Kroužky otevíráme pro děti od 6 let. Nejdřív se učíme padat a dopadat, skoky stavíme postupně a vždycky s trenérem — víc o tom píše Matyáš v článku <a href=\"/aktuality/proc-padat-spravne-zaklady-roll\">Proč padat správně</a>.",
      },
    ],
  },
]

/* --------------------------------------------------------------- čtení -- */

type CmsRow = Record<string, unknown>
type CmsImage = { url?: unknown; alt?: unknown }
type DocReader = (options: { type: string; sort?: { field: string; direction: "asc" | "desc" }; perPage?: number }) => Promise<CmsRow[]>

const FALLBACK_COVER = { url: `${A}training.jpg`, alt: "Parkourový trénink" }

const entity = (s: string) =>
  s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#8211;|&ndash;/g, "–").replace(/&#8222;|&#8220;|&quot;/g, '"').replace(/&#8230;/g, "…")

const textOf = (html: string) => entity(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()

/** Bohatý text ze Studia jen s povolenými značkami (`<b>`, `<i>`, `<a href>`). */
const inline = (html: string) =>
  entity(
    html
      .replace(/<(\/?)strong\b[^>]*>/gi, "<$1b>")
      .replace(/<(\/?)em\b[^>]*>/gi, "<$1i>")
      .replace(/<a\b[^>]*href="([^"]+)"[^>]*>/gi, (_m, href: string) => (/^(https:\/\/|\/|mailto:|tel:)/.test(href) ? `<a href="${href.replace(/"/g, "&quot;")}">` : "<a>"))
      .replace(/<(?!\/?(?:b|i|a)\b)[^>]+>/gi, " ")
  )
    .replace(/\s+/g, " ")
    .trim()

const anchor = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "oddil"

/** HTML článku → bloky stránky (odstavce, mezititulky, seznamy, citáty). První odstavec = úvod. */
function htmlToBlocks(html: string): NewsBlock[] {
  const blocks: NewsBlock[] = []
  const re = /<(h[1-6]|p|ul|ol|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi
  let m: RegExpExecArray | null
  let found = false
  while ((m = re.exec(html))) {
    found = true
    const tag = m[1].toLowerCase()
    const inner = m[2]
    if (tag.startsWith("h")) {
      const text = textOf(inner)
      if (text) blocks.push({ type: "heading", id: anchor(text), text })
    } else if (tag === "ul" || tag === "ol") {
      const items = Array.from(inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi), (li) => ({ text: inline(li[1]) })).filter((i) => i.text)
      if (items.length) blocks.push({ type: "list", style: "bullet", items })
    } else if (tag === "blockquote") {
      const text = textOf(inner)
      if (text) blocks.push({ type: "quote", text })
    } else {
      const h = inline(inner)
      if (textOf(h)) blocks.push({ type: blocks.some((b) => b.type === "lede") ? "paragraph" : "lede", html: h })
    }
  }
  if (!found) {
    for (const part of html.split(/<br\s*\/?>\s*<br\s*\/?>|\n\s*\n/)) {
      const h = inline(part)
      if (textOf(h)) blocks.push({ type: blocks.length ? "paragraph" : "lede", html: h })
    }
  }
  return blocks
}

const imageOf = (v: unknown, fallbackAlt: string): NewsImage | null => {
  const img = v as CmsImage | null
  const url = img && typeof img.url === "string" ? img.url : ""
  return url ? { url, alt: stringValue(img?.alt).trim() || fallbackAlt } : null
}

const slugOf = (v: unknown) => (v && typeof v === "object" ? stringValue((v as { current?: unknown }).current) : stringValue(v)).trim()

function toPost(d: CmsRow): NewsPost | null {
  const slug = slugOf(d.slug)
  const title = stringValue(d.title).trim()
  if (!slug || !title) return null
  const bodyHtml = stringValue(d.body)
  const body = htmlToBlocks(bodyHtml)
  const photos = (Array.isArray(d.fotky) ? d.fotky : []).map((f) => imageOf(f, title)).filter((x): x is NewsImage => !!x)
  for (let i = 0; i < photos.length; i += 2) body.push({ type: "image", images: photos.slice(i, i + 2), wide: photos.length === 1 })
  const words = textOf(bodyHtml).split(" ").filter(Boolean).length
  const perex = stringValue(d.perex).trim() || textOf(bodyHtml).slice(0, 180)
  const cat = (NEWS_CATEGORIES as Record<string, NewsCategory>)[stringValue(d.rubrika)] ?? NEWS_CATEGORIES.krouzky
  const tags = (Array.isArray(d.stitky) ? d.stitky : []).map((x) => stringValue(x).trim()).filter(Boolean)
  return {
    slug,
    title,
    perex,
    category: cat,
    tags: tags.length ? tags : undefined,
    date: stringValue(d.datum) || new Date(0).toISOString(),
    readMinutes: Math.max(1, Math.round(words / 200)),
    author: { name: stringValue(d.autor).trim() || "Family of Move", role: "Family of Move" },
    cover: imageOf(d.cover, title) ?? FALLBACK_COVER,
    body,
  }
}

/** Články ze Studia; prázdné Studio (nebo výpadek) = ukázky z prototypu. */
async function allPosts(): Promise<NewsPost[]> {
  // `draftMode()` mimo try/catch — v Next je to dynamické API, ne chyba.
  const preview = (await draftMode()).isEnabled
  try {
    const read = readerFor({ draft: preview }) as DocReader
    const rows = await read({ type: "aktualita", sort: { field: "data.datum", direction: "desc" }, perPage: 500 })
    const posts = rows.map(toPost).filter((p): p is NewsPost => !!p)
    if (posts.length) return posts
  } catch {
    /* výpadek CMS: ukázky */
  }
  return POSTS
}

const byDateDesc = (a: NewsPost, b: NewsPost) => Date.parse(b.date) - Date.parse(a.date)

/** Štítek do adresy (`?stitek=`): malými písmeny, mezery jako pomlčky. */
export const tagSlug = (tag: string) => tag.trim().toLowerCase().replace(/\s+/g, "-")

/**
 * Výpis aktualit, nejnovější první.
 *
 * `category` = slug kategorie (`tabory`), `tag` = slug štítku (`roll`).
 * Vrací stránku článků a celkový počet po filtru (na stránkování).
 */
export async function listNews({
  category,
  tag,
  limit,
  offset = 0,
}: {
  category?: string
  tag?: string
  limit?: number
  offset?: number
} = {}): Promise<{ posts: NewsPost[]; count: number }> {
  let all = [...(await allPosts())].sort(byDateDesc)
  if (category) all = all.filter((p) => p.category.slug === category)
  if (tag) all = all.filter((p) => p.tags?.some((t) => tagSlug(t) === tag))
  const start = Math.max(0, offset)
  const posts = limit === undefined ? all.slice(start) : all.slice(start, start + Math.max(0, limit))
  return { posts, count: all.length }
}

/** Jeden článek podle slugu, nebo `null`. */
export async function getNews(slug: string): Promise<NewsPost | null> {
  return (await allPosts()).find((p) => p.slug === slug) ?? null
}

/** Kategorie, které mají aspoň jeden článek (pro filtr), v pořadí `NEWS_CATEGORIES`. */
export async function listNewsCategories(): Promise<NewsCategory[]> {
  const used = new Set((await allPosts()).map((p) => p.category.slug))
  return Object.values(NEWS_CATEGORIES).filter((c) => used.has(c.slug))
}

/**
 * Související články: nejdřív stejná kategorie, pak společné štítky, pak
 * nejnovější ostatní. Nikdy nevrátí článek sám sebe.
 */
export async function relatedNews(slug: string, n = 3): Promise<NewsPost[]> {
  const all = await allPosts()
  const post = all.find((p) => p.slug === slug)
  const others = all.filter((p) => p.slug !== slug).sort(byDateDesc)
  if (!post) return others.slice(0, n)
  const tags = new Set((post.tags ?? []).map(tagSlug))
  const score = (p: NewsPost) =>
    (p.category.slug === post.category.slug ? 10 : 0) +
    (p.tags ?? []).filter((t) => tags.has(tagSlug(t))).length
  return others
    .map((p, i) => ({ p, s: score(p), i }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, n)
    .map(({ p }) => p)
}
