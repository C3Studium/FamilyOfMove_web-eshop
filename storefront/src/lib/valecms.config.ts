// Tenhle web, jako konfigurace.
//
// VALECMS je knihovna; tenhle soubor je jediný popis toho, z čeho se skládá
// TENHLE web. Stránka je route, dokumenty, které drží, a to, kam jejich pole
// padají do props, které dostanou sekce.
//
// Musí projít přes `defineSite`. Holý objekt se stejnými klíči projde čtením
// i buildem a rozbije se až při publikaci: revalidace se ptá téhle konfigurace,
// které stránky přegenerovat, a na nezpracovaném objektu neví.
//
// ## Co sem patří a co ne
//
// Jen redakční obsah. Produkty, ceny, sklad, objednávky, kurzy a rezervace
// jsou Medusa a zůstávají v Meduse — CMS se jich nedotkne. Sem patří texty a
// obrázky, které dřív žily v Sanity: hero na úvodní stránce, uvítací blok
// e-shopu, text o kurzech, kontakt, mapa.
//
// ## Klíče bloků
//
// `copy: 'index'` znamená „všechny bloky typu siteCopy, které mají
// `page: 'index'`". Ty hodnoty zároveň naplňují výběr ve formuláři — schéma
// siteCopy čte volby pole `page` právě odsud, takže stránka, která tu není,
// nejde v CMS naplnit textem („Neplatná volba").
//
// Vlastní `key` bloku je dotovaný identifikátor (`index.hero`), podle kterého
// si ho komponenta vyzvedne. Je to smlouva s kódem — přejmenovat ho znamená
// přepsat i komponentu.
import { defineGlobals, definePage, defineSite, defineSurface } from '@c3studium/valecms/site'

import { studioPreviewListed } from './studio-preview/pages'
import { texts } from './texts'

/**
 * Úvodní stránka.
 *
 * Bloky, které tu dnes stojí (klíče odpovídají tomu, co se migruje ze Sanity):
 * `index.hero` (introHero), `index.news` (newsText), `index.ecom-intro`
 * (ecomIntro), `index.ecom-entry`, `index.ecom-desc`, `index.ecom-cta`.
 *
 * Přibylo mimo migraci: `index.ecom-carousel` — texty sekce „02 · Výběr z provozovny"
 * (lišta, uvození, věta o zakázkách, popisek scrollování). Fotky karuselu v tom bloku
 * NEJSOU a nemají tam být: jdou odjinud a upravovat je přes CMS už jednou rozbilo
 * backend i e-shop.
 *
 * `index.seo` — titulek stránky (`title`, celý, bez přípony — úvodní stránka je
 * značka sama) a popis pro vyhledávače (první odstavec `body`). Stejný blok
 * `<stránka>.seo` mají Kurzy, O mně, Výroba, Dotazy a Obchod; tam se k titulku
 * „| Family of Move" připojí samo (`getPageSeo`).
 */
/*
 * ## Proč jsou routy s `/cz`, a ne `/`
 *
 * Stránky webu žijí pod `app/[countryCode]/…`, takže veřejná adresa úvodní
 * stránky je `/cz`, ne `/`. Deklarovat tu `/` má dva důsledky, oba špatné:
 *
 * 1. Náhled by se rozbil. `preview/frame.js` dělá u kořene výjimku —
 *    `path === '/' ? HOME_PREVIEW_PATH : path` — a načte do iframu
 *    `/studio/preview/home`. Tuhle stránku ale nikdo nezakládá: není v
 *    `DOCS.md`, instalátor ji nevytváří a `doctor` ji nekontroluje. Catch-all
 *    `app/studio/[[...path]]` ji spolkne a v rámu se objeví samo Studio —
 *    „Tento typ obsahu neexistuje", nula upravitelných prvků.
 * 2. Publikace by přegenerovala cestu, která neexistuje.
 *
 * S konkrétní routou výjimka nenastane, rám načte skutečnou adresu a
 * revalidace míří na stránku, která opravdu je.
 */
const homepage = definePage({
    route: '/cz',
    title: 'Hlavní stránka',
    // Všechny bloky typu siteCopy, které mají `page: 'index'`.
    copy: 'index',
    // Pojmenované zdroje dokumentů. Klíč je jméno, pod kterým dorazí do props.
    sources: {},
})

/**
 * Časté dotazy.
 *
 * Samotné otázky a odpovědi jsou položky bloku (`siteCopy` má na ně
 * `question`/`answer`), ne vlastní typ — je to text jedné stránky, ne
 * záznamy, na které by někdo odkazoval odjinud.
 *
 * Bloky: `dotazy.hero` (úvodní obrazovka), `dotazy.otazky` (texty kolem
 * seznamu a kontaktní výzva), `dotazy.galerie` (fotky shaderu + kontaktu),
 * `dotazy.seo` (titulek a popis pro vyhledávače).
 *
 * Všechny otázky včetně právních (zakázky, kurzy, poukazy, bezpečnost,
 * rozbitá zásilka) jsou od 15. 11. 2026 jen ve Studiu — dřív je držel kód
 * (`lib/legal/faq.ts`, dnes už jen výchozí obsah pro `scripts/seed-faq.mjs`).
 * Pozor při úpravách: odpovědi o vracení a reklamacích se musí shodovat
 * s obchodními podmínkami.
 *
 * Samotné otázky NEJSOU blok: jsou to dokumenty typu `qna` (viz
 * valecms.types.ts) — jedna otázka = jeden dokument, ve Studiu vlastní
 * sekce „Dotazy". `kategorie` na otázce je jméno čipu ve filtru (stejné
 * slovo = stejný čip, prázdné = jen pod „Vše"), `poradi` řadí otázky i
 * čipy. Na stránce se otázka rozklikává přes `editableDoc` — popup
 * s celým formulářem. Fotky (`dotazy-FAQ1`…`FAQ4`) jsou v knihovně.
 */
const dotazy = definePage({
    route: '/cz/dotazy',
    title: 'Dotazy',
    copy: 'dotazy',
    sources: {},
})

/* ---------------------------------------------- další redakční stránky -- */
// Obchod, košík, … — texty, které dřív ležely jen v kódu (docs/cms/00-plan.md, E).
// Bez importu z vedlejšího souboru: konfiguraci čtou i Node skripty
// (`--import @c3studium/valecms/register.mjs`) a relativní import bez přípony
// by tam neprošel.
//
// Výchozí text každého bloku zůstává v komponentě a CMS ho jen přebíjí —
// prázdný blok (nebo výpadek CMS) = web jako dřív. `scripts/seed-texts.mjs`
// bloky založí s dnešními texty, ať je majitelka ve Studiu najde vyplněné.
//
// Co tu schválně NENÍ: texty vázané na zákon nebo na logiku obchodu —
// souhlasy, předsmluvní informace a nápověda v pokladně, poučení o
// odstoupení, ceny a § 12a, upozornění u zakázek, vysvětlení řazení
// v obchodě, chybové hlášky. Ty se mění v PR, ne ve Studiu.
//
// ## Stránka výrobku jako globální bloky
//
// Společné texty všech výrobků (`global.produkt`) nejsou stránka: routa
// `/cz/products/[handle]` je dynamická a `definePage` ji přijme jen s `paths`
// nad zdrojem z CMS (`site/define.js`) — výrobky ale drží Medusa, CMS žádný
// takový zdroj nemá. Globální blok se při publikaci přegeneruje všude
// (`routesForDocument` → `everywhere`), takže dojde i na každý výrobek.
const textPages: ReturnType<typeof definePage>[] = [
    /**
     * Obchod — katalog.
     *
     * Bloky: `obchod.vyber` (úvod nad katalogem: obočí `accent.0`, nadpis
     * `title` + zvýrazněný `headline`, odstavec `body`), `obchod.seo`,
     * `obchod.katalog` (položky: `filtry.nadpis`; prázdný výsledek
     * `prazdne.stitek`, `prazdne.nadpis`, `prazdne.text`, `prazdne.tlacitko`;
     * chyba načtení `chyba.stitek`, `chyba.nadpis`, `chyba.text`; záložní texty
     * karty výrobku `karta.druh` a `karta.popis` — jen když výrobek vlastní
     * nemá; vada u kusu „Poškozený" je vždy z kódu).
     *
     * Filtry a vysvětlení řazení („Doporučené", FEATURED_EXPLANATION) zůstávají
     * v kódu — popisují logiku katalogu a musí s ní souhlasit. Velké hero
     * obchodu (`ShopHero`) se dnes nevykresluje, a proto pro něj blok není.
     */
    definePage({
        route: '/cz/store',
        title: 'Obchod',
        copy: 'obchod',
        sources: {},
    }),
    /**
     * Košík a nákup — od košíku po poděkování.
     *
     * Bloky na samotné stránce košíku: `kosik.uvod` (nadpis `title`, věta
     * `body`, položky `oboci` — před počtem kusů — a `souhrn` — poznámka
     * nad souhrnem), `kosik.prazdny` (prázdný košík: `title`, `body`, tlačítko
     * `accent.0`), `kosik.prihlaseni` (výzva k přihlášení: `title`, `body`,
     * tlačítko `accent.0`), `kosik.vypis` (výpis a souhrn: `polozky.oboci`,
     * `polozky.nadpis`, `souhrn.oboci`, `souhrn.nadpis`, `souhrn.nadpis-kratky`
     * — na telefonu —, `souhrn.tlacitko`; částky, doprava a DPH jsou v kódu).
     *
     * Stejná stránka nese i texty kroků, které na vlastní adrese bez
     * parametru nejsou (`/cart/[id]/…`, `/order/[id]/confirmed`,
     * `/express-checkout/…`) — upravují se ve formuláři bloku:
     * `kosik.platba-zrusena` (nadpis, výzva k zaplacení v `body`, položky
     * `oboci`, `tlacitko.zaplatit`, `tlacitko.kosik`; věta s důvodem od
     * brány je v kódu), `kosik.platba-potvrzena`
     * (čekání, než se objednávka uloží; stav „sama se nedokončila — znovu
     * neplaťte" je v kódu), `kosik.platba-ceka` (čekání na banku, položky
     * `oboci` a `poznamka` o obnovování), `kosik.objednavka-hotova` (poděkování:
     * obočí `accent.0`, `title`, `headline`), `kosik.objednavka-pomoc`
     * (okénko s kontaktem: obočí `accent.0`, nadpis `title`),
     * `kosik.rychly-nakup` (úvod rychlého nákupu: lišta `accent.0`, `title`,
     * `headline`, `body`), `kosik.rychly-vysledek` (výsledky rychlého nákupu,
     * položky `hotovo.*`, `overujeme.*`, `zruseno.*`, `nedokonceno.*` —
     * `.stitek`, `.nadpis` s koncem v `note`, `.text`; věta „Nic jsme vám
     * nestrhli." za neúspěšnou platbou je v kódu).
     */
    definePage({
        route: '/cz/cart',
        title: 'Košík a nákup',
        copy: 'kosik',
        sources: {},
    }),
    /**
     * Odběr novinek — kam vedou odkazy z e-mailů (potvrzení, odhlášení).
     *
     * Blok: `newsletter.stavy` — položky `<stav>.stitek`, `<stav>.nadpis`
     * (konec nadpisu v `note`) a `<stav>.text` pro `vychozi`, `potvrzeno`,
     * `odhlaseno`, `odhlaseno-upozorneni`, `jiz-odhlaseno`, `neplatny-odkaz`,
     * `chyba`. Odstavec u odmítnutí upozornění (`odhlaseno-upozorneni`) je
     * v kódu: říká, co přestane chodit a co chodit dál bude.
     */
    definePage({
        route: '/cz/newsletter',
        title: 'Odběr novinek',
        copy: 'newsletter',
        sources: {},
    }),
    /**
     * Účet zákazníka — přihlášení, přehled, objednávky.
     *
     * Na `/cz/account` je podle stavu buď přihlášení, nebo přehled účtu; náhled
     * Studia (bez přihlášeného zákazníka) ukáže přihlášení, ostatní bloky se
     * upravují ve formuláři.
     *
     * Bloky (položky klíčované popiskem): `ucet.formular` (formulář přihlášení
     * a registrace: `prihlaseni.nadpis`, `prihlaseni.text`, `prihlaseni.tlacitko`,
     * `prihlaseni.bez-uctu`, `prihlaseni.zalozit`, `prihlaseni.zapomenute`,
     * `registrace.nadpis`, `registrace.text`, `registrace.tlacitko`,
     * `registrace.mate-ucet`, `registrace.prihlasit`), `ucet.prehled` (přehled
     * po přihlášení: `oboci`, `pozdrav`, `prihlasen`, `profil.popisek`,
     * `profil.hotovo`, `adresy.text`, `objednavky.nadpis`, `objednavky.prazdne`),
     * `ucet.objednavky` (seznam objednávek: `oboci`, `nadpis` se zvýrazněným
     * koncem v `note`, `text`; bez objednávky `prazdne.nadpis`, `prazdne.text`;
     * počet objednávek je údaj).
     *
     * Hero vedle formuláře (nadpis, obočí, poznámka) je dál `global.prihlaseni`.
     * V kódu zůstává: souhlas pod registrací, popisky polí, chybové hlášky,
     * obnova hesla a ověření e-mailu (podpůrné obrazovky — do Studia na přání
     * nejdou, viz `global.prihlaseni`) a mazání účtu (co se smaže a co musí
     * zůstat kvůli účetnictví).
     */
    definePage({
        route: '/cz/account',
        title: 'Účet zákazníka',
        copy: 'ucet',
        sources: {},
    }),
    /**
     * Pokladna — jen úvodní věty, nic z toho, co se k objednávce váže.
     *
     * Bez zboží je v pokladně jen prázdný košík (`pokladna.prazdno`), ostatní
     * bloky se tedy upravují ve formuláři.
     *
     * Bloky: `pokladna.uvod` (hlavička: `title` + zvýrazněný `headline`, věta
     * `body`, položka `zpet` — odkaz do košíku; počet výrobků je údaj),
     * `pokladna.souhrn` (pravý sloupec: `oboci`, `nadpis`), `pokladna.kroky`
     * (úvodní věty kroků: `doprava.otazka`, `platba.otazka`, `adresa.ulozene`,
     * `adresa.firma`).
     *
     * V kódu zůstává všechno ostatní: souhlasy a předsmluvní informace, názvy
     * a pořadí kroků, věty u způsobů platby (záloha, Balíkovna, dobírka, kdy se
     * platí), slevové kódy a jejich pravidla, upozornění u zakázky a dovolené,
     * chybové hlášky, ceny.
     */
    definePage({
        route: '/cz/checkout',
        title: 'Pokladna',
        copy: 'pokladna',
        sources: {},
    }),
]

/* ------------------------------------------------ právní dokumenty -- */
/*
 * Právní dokumenty — znění ve Studiu, vydané znění zamčené (od 15. 10. 2026,
 * docs/cms/00-plan.md, C).
 *
 * Obchodní podmínky, reklamační řád a protokol, odstoupení, ochrana osobních
 * údajů, cookies a doprava a platba jsou typ `pravniDokument` („Právní
 * dokumenty", `valecms.types.ts`): jeden dokument = jedno znění s datem
 * platnosti, celé — kapitoly s kotvami, bloky, odstavce. Web je čte přes
 * sloučený registr (`src/lib/legal/registry.ts`, `@lib/data/legal-registry`):
 * znění ze Studia přebíjí kopii v repu, ale VYDANÉ znění (PDF zveřejněné
 * v úložišti) se bere jen z otisku v repu a Studio ho nepustí změnit
 * (`app/api/cms/[...route]` + `lib/legal/cms-guard.ts`).
 *
 * Starý blok `<stránka>.text` (siteCopy), který kdysi přepisoval znění
 * kapitolu po kapitole podle pořadí, se nečte a nevrací — proto tu stránky
 * nemají `copy`. Mají jen `sources`: tím se objeví v náhledu Studia
 * a publikace právního dokumentu přegeneruje jejich adresy. (Stránky jsou
 * beztak dynamické — layout čte cookies.) Publikace kteréhokoli znění sáhne
 * na všechny právní stránky: tělo dokumentu nemá `kind`, podle kterého by se
 * zdroj dal zúžit (`sourceHolds` v `site/deps.js`), a sedm stránek navíc nic
 * nestojí.
 */
const legalPage = (route: string, title: string) =>
    definePage({ route, title, sources: { pravni: { type: 'pravniDokument' } } })

const legalPages: ReturnType<typeof definePage>[] = [
    legalPage('/cz/smluvni-podminky', 'Obchodní podmínky'),
    /*
     * Konkrétní znění obchodních podmínek (`/cz/smluvni-podminky/2026-10-15`) —
     * archiv pro objednávky uzavřené podle staršího znění. Jediný dokument,
     * který stránku po verzích má (`VERSIONED_SLUGS` v `modules/legal/page-data.ts`).
     */
    definePage({
        route: '/cz/smluvni-podminky/[version]',
        title: 'Obchodní podmínky — znění',
        sources: { pravni: { type: 'pravniDokument' } },
        paths: {
            pravni: (body: Record<string, unknown>) =>
                body?.dokument === 'obchodni-podminky' &&
                typeof body?.platnost === 'string' &&
                /^\d{4}-\d{2}-\d{2}$/.test(body.platnost)
                    ? `/cz/smluvni-podminky/${body.platnost}`
                    : null,
        },
    }),
    legalPage('/cz/reklamacni-rad', 'Reklamační řád'),
    legalPage('/cz/reklamacni-protokol', 'Reklamační protokol'),
    legalPage('/cz/odstoupeni-od-smlouvy', 'Odstoupení od smlouvy'),
    legalPage('/cz/ochrana-osobnich-udaju', 'Ochrana osobních údajů'),
    legalPage('/cz/cookies', 'Používání cookies'),
    legalPage('/cz/doprava-a-platba', 'Doprava a platba'),
    /*
     * Certifikáty — protokoly o nezávadnosti glazur a prohlášení o shodě
     * (typ `certifikat`). majitelka je nahrává ve Studiu; publikace dokladu
     * přegeneruje tuhle stránku. Bez `copy`: úvodní texty jsou zákonem
     * vázané (co protokol musí pokrýt) a zůstávají v kódu.
     */
    definePage({
        route: '/cz/certifikaty',
        title: 'Certifikáty a protokoly',
        sources: { certifikaty: { type: 'certifikat' } },
    }),
]

/* ------------------------------------------------------------- povrchy -- */
/*
 * Texty, na které v „Upravit kontent" nejde kliknout (od 15. 10. 2026).
 *
 * Klikací úprava hledá prvek podle polohy na stránce. Co je zavřené (okno,
 * panel v menu), co se ukáže jen v určitém stavu (výsledek platby, stránka
 * z e-mailu, prázdný katalog), co potřebuje košík nebo přihlášení (pokladna,
 * účet) a co na stránce vidět není vůbec (SEO), tak na stránce najít nejde.
 * Studio to nabízí ve dvou záložkách vedle „Stránek" — v obou formulář se
 * VŠEMI texty bloku, i těmi, které na stránce v daném stavu nejsou (věty po
 * odeslání, vzory polí, stavy plateb…):
 *
 * - **Modály** — okna a panely. Když je okno na stránce, která je zrovna
 *   v rámu, otevře se pod formulářem samo (`useStudioSurface` v komponentě,
 *   výběr uzavírá `surfaceRoot`), ať je vidět, o čem formulář je. Rezervace
 *   kurzu je jen na Kurzech, ostatní okna na každé stránce.
 * - **Seznamy** — stavy, kroky nákupu, účet, stránky z e-mailu, SEO.
 *
 * Formulář ukládá KONCEPT. Publikuje se v Obsahu (Texty na webu → blok →
 * Publikovat, nebo Přehled → Naposledy upraveno): tlačítko Publikovat
 * v „Upravit kontent" bere jen bloky, které jsou vidět na stránce v rámu,
 * a zavřené okno ani stav tam nejsou (ValeCMS 0.1.52, nahlášeno autorovi).
 * Texty otevřeného okna jdou upravit i klikáním: Náhled → otevřít okno na
 * stránce (Kontakt, lupa, košík, „Vybrat termín") → Náhled vypnout → klik
 * na text; takové úpravy Publikovat nahoře najde.
 *
 * Povrchy schválně NEMAJÍ `preview` (stránku, na kterou Studio rám přepne):
 * ve Studiu pod App Routerem změna `?p=` přemountuje celé Studio (segment
 * stránky je klíčovaný parametry adresy), takže výběr povrchu by po přepnutí
 * rámu zmizel a záložka spadla na „Stránky". Změřeno 15. 10. 2026, nahlášeno.
 *
 * `name` je smlouva s komponentou (`useStudioSurface('kontaktni-okno')`),
 * `copy` je `key` bloku. Pořadí je pořadí ve Studiu.
 */
const modal = (name: string, title: string, copy: string) =>
    defineSurface({ name, title, copy, kind: 'modal' })
const form = (name: string, title: string, copy: string) =>
    defineSurface({ name, title, copy, kind: 'list' })

const surfaces = [
    // Modály — okno se pod formulářem otevře samo, je-li na stránce v rámu.
    modal('kontaktni-okno', 'Kontaktní okno', 'global.kontaktni-okno'),
    modal('kosik-panel', 'Košík v menu a doprava zdarma', 'global.kosik'),
    modal('hledani', 'Hledání v menu', 'global.hledani'),

    // Seznamy.
    // Kontaktní e-maily — dvě adresy, které web vypisuje na desítkách míst
    // (dotazy × objednávky a zakázky). Na žádné stránce nejsou „doma", proto
    // tady, nahoře, kde je majitelka najde.
    form('kontakty', 'Kontaktní e-maily — dotazy a objednávky', 'global.kontakty'),
    // Nákup — od košíku po poděkování (bez košíku nebo objednávky nejsou vidět).
    form('kosik.uvod', 'Košík — úvod, když v něm něco je', 'kosik.uvod'),
    form('kosik.vypis', 'Košík — výpis a souhrn', 'kosik.vypis'),
    form('kosik.prihlaseni', 'Košík — výzva k přihlášení', 'kosik.prihlaseni'),
    form('pokladna.uvod', 'Pokladna — hlavička', 'pokladna.uvod'),
    form('pokladna.souhrn', 'Pokladna — souhrn objednávky', 'pokladna.souhrn'),
    form('pokladna.kroky', 'Pokladna — úvodní věty kroků', 'pokladna.kroky'),
    form('platba.zrusena', 'Platba — nezaplaceno (zrušená platba)', 'kosik.platba-zrusena'),
    form('platba.potvrzena', 'Platba — dokončujeme objednávku', 'kosik.platba-potvrzena'),
    form('platba.ceka', 'Platba — čekáme na banku', 'kosik.platba-ceka'),
    form('objednavka.hotova', 'Objednávka — poděkování', 'kosik.objednavka-hotova'),
    form('objednavka.pomoc', 'Objednávka — okénko „Potřebujete pomoct?"', 'kosik.objednavka-pomoc'),
    form('rychly-nakup.uvod', 'Rychlý nákup — úvod', 'kosik.rychly-nakup'),
    form('rychly-nakup.vysledek', 'Rychlý nákup — výsledek platby', 'kosik.rychly-vysledek'),
    // Účet — bez přihlášení je vidět jen přihlašovací formulář.
    form('ucet.formular', 'Účet — přihlášení a registrace', 'ucet.formular'),
    form('ucet.hero', 'Účet — nadpis a fotka vedle formuláře', 'global.prihlaseni'),
    form('ucet.prehled', 'Účet — přehled po přihlášení', 'ucet.prehled'),
    form('ucet.objednavky', 'Účet — seznam objednávek', 'ucet.objednavky'),
    // Stavy a stránky, kam se chodí z e-mailu nebo omylem.
    form('produkt', 'Stránka výrobku — společné texty', 'global.produkt'),
    form('obchod.katalog', 'Obchod — filtry, prázdný výsledek a chyba', 'obchod.katalog'),
    form('newsletter.stavy', 'Odběr novinek — stránky z odkazů v e-mailu', 'newsletter.stavy'),
    form('newsletter.paticka', 'Newsletter v patičce — po odeslání', 'global.newsletter'),
    form('nenalezeno', 'Stránka nenalezena (404)', 'global.nenalezeno'),
    // SEO — titulek a popis pro vyhledávače; na stránce vidět nejsou.
    form('seo.index', 'SEO — Úvodní stránka', 'index.seo'),
    form('seo.dotazy', 'SEO — Dotazy', 'dotazy.seo'),
    form('seo.obchod', 'SEO — Obchod', 'obchod.seo'),
]

/* -------------------------------------------------------- ukázkové stránky -- */
/*
 * Stránky, které bez objednávky, tokenu, rezervace nebo poukazu nejdou
 * otevřít (potvrzení objednávky, úprava z e-mailu, rezervace kurzu, poukaz…).
 * Seznam a vysvětlení jsou v `./studio-preview/pages`: každá vyhrazená adresa
 * (`/cz/order/ukazka/confirmed`) je tu obyčejná stránka se jménem, a když ji
 * otevře přihlášený redaktor, `middleware.ts` ji přepíše na skutečná data.
 *
 * Statická route bez vlastního souboru — knihovna to jednou za proces zaloguje
 * („…ke které v src/pages není soubor") a stránku do seznamu dá i tak.
 * Dynamickou route (`[id]`) by Studio umělo jen s adresami z dokumentů CMS,
 * a objednávky v CMS nejsou.
 */
const previewPages = studioPreviewListed.map((page) =>
    definePage({ route: page.path, title: page.title, ...(page.copy ? { copy: page.copy } : {}) })
)

/*
 * Skupiny v seznamu stránek „Upravit kontent" (15. 11. 2026, vývojář) — aby se
 * v sedmdesáti adresách dalo zorientovat. Pořadí skupin je pořadí tady;
 * uvnitř skupiny pořadí konfigurace. Skupinu čte záplata ValeCMS
 * (patches/@c3studium__valecms@0.1.52.patch: definePage `group`).
 */
const SKUPINY_STRANEK = [
    'Hlavní stránky',
    'Obchod a výrobky',
    'Košík a pokladna',
    'Účet zákazníka',
    'Objednávky, kurzy a poukazy',
    'Heslo a přihlášení',
    'Právní stránky',
    'Ostatní',
] as const

const skupinaStranky = (route: string): (typeof SKUPINY_STRANEK)[number] => {
    const r = route.replace(/^\/cz/, '') || '/'
    if (['/', '/dotazy'].includes(r)) return 'Hlavní stránky'
    if (r.startsWith('/store') || r.startsWith('/products')) return 'Obchod a výrobky'
    if (r.startsWith('/cart') || r.startsWith('/checkout') || r.startsWith('/payment') || r.startsWith('/express-checkout'))
        return 'Košík a pokladna'
    if (r.startsWith('/account')) return 'Účet zákazníka'
    if (r.startsWith('/order') || r.startsWith('/kurzy/') || r.startsWith('/poukaz')) return 'Objednávky, kurzy a poukazy'
    if (['/reset-password', '/verify-email', '/forgot-password'].includes(r)) return 'Heslo a přihlášení'
    if (
        r.startsWith('/smluvni-podminky') ||
        ['/reklamacni-rad', '/reklamacni-protokol', '/odstoupeni-od-smlouvy', '/ochrana-osobnich-udaju', '/cookies', '/doprava-a-platba', '/certifikaty'].includes(r) ||
        r.startsWith('/pravni-dokument')
    )
        return 'Právní stránky'
    return 'Ostatní'
}

type StrankaKonfigurace = { route: string } & Record<string, unknown>
const vsechnyStranky = [
    homepage, dotazy, ...textPages, ...legalPages, ...previewPages,
] as unknown as StrankaKonfigurace[]
const strankySkupinami = vsechnyStranky
    .map((page, index) => ({
        page: definePage({ ...page, group: skupinaStranky(page.route) } as never) as unknown as StrankaKonfigurace,
        index,
    }))
    .sort(
        (x, y) =>
            SKUPINY_STRANEK.indexOf(skupinaStranky(x.page.route)) - SKUPINY_STRANEK.indexOf(skupinaStranky(y.page.route)) ||
            x.index - y.index
    )
    .map(({ page }) => page)

export default defineSite({
    // Texty obchodu (Právní věci a texty): věty, které se ve Studiu přepisují na stránce.
    texts,
    pages: strankySkupinami,
    surfaces,
    /*
     * Jedenáct adres pro tentýž obsah.
     *
     * Stránky žijí pod `app/[countryCode]/` a Medusa má tři regiony:
     * Česká republika (cz), Polsko (pl) a Europe (sk, si, dk, fr, de, it, es,
     * se, gb). Úvodní stránka se tedy servíruje na jedenácti adresách, ne na
     * jedné — ověřeno, `/cz`, `/de`, `/pl` i `/gb` vrací 200.
     *
     * Bez tohohle seznamu by publikace přegenerovala jen `/cz/…` a zbylých
     * deset by drželo starý obsah. Navíc tiše: v CMS by to vypadalo jako
     * publikované.
     *
     * Není to o překladech — texty jsou jedny, česky. Jde o to, na kolika
     * adresách se vykreslují.
     *
     * Když v Meduse přibude region, patří jeho země i sem.
     */
    prefixes: ["cz", "pl", "sk", "si", "dk", "fr", "de", "it", "es", "se", "gb"],
    /*
     * Recenze: dvě různé věci, každá na jednom místě.
     *
     * - Recenze VÝROBKŮ drží Medusa (`/admin/reviews`, workflow `create-review`,
     *   store endpoint pro zákazníky) — ty do Studia nepatří.
     * - Recenze KLUBU (Family of Move — „Co o nás říkají" na hlavní stránce,
     *   rodiče a děti o trénincích a táborech) drží CMS: typ `review`
     *   s frontou ke schválení ve Studiu.
     *
     * Dokud jsou to dvě různé věci, nejsou to dvě fronty na jednu věc.
     */
    reviews: true,
    /*
     * E-shop a Aktivity ve Studiu (ValeCMS 2.1.0-alpha.3, 9. 12. 2026).
     *
     * E-shop = merch (prodává Radek Keclík): bez zakázek, bez poškozených kusů
     * a bez kurzů — kroužky a tábory spolku jsou v Aktivitách (vlastní ComGate
     * a doklady). Napojení přes env: MEDUSA_INTERNAL_URL + STUDIO_SHARED_SECRET
     * (E-shop), ACTIVITIES_ADMIN_URL + ACTIVITIES_SHARED_SECRET (Aktivity).
     */
    // Typy alpha.3 znají jen `shop?: boolean` a `activities` vůbec, kód (site/define.js)
    // bere `shop: { without }` i `activities` — proto rozbalením, bez kontroly typů.
    ...({ shop: { without: ["commissions", "damaged", "courses"] }, activities: true } as object),
    /*
     * ZÁKAZNICKÉ e-maily posílá Medusa; CMS posílá jen ty svoje.
     *
     * Backend má vlastní resend modul a šablony: potvrzení objednávky,
     * rezervace kurzu, připomínka tři dny předem, zrušený termín, vrácení
     * peněz. To zůstává — pošta CMS k zákazníkovi nikdy nemluví. Posílá
     * pozvánky do Studia (přístup + heslo pro majitelku a redakci) a hlášení
     * o publikovaných změnách správci; s `mail: false` se pozvánky tvářily,
     * že odešly „jinou cestou", a reálně nechodily vůbec. Odesílatele čte
     * z CMS_MAIL_FROM + RESEND_API_KEY v .env.local — stejná ověřená doména
     * jako Medusa, jiný obsah i příjemci.
     */
    mail: true,
    // Co `_app` vykresluje pod každou routou — patička, kontakt. Publikace
    // takového bloku sáhne na každou stránku, a proto se to říká tady nahlas.
    //
    // Bloky: `global.kontakt` (kontakt), `global.mapa` (mapa),
    // `global.news-popup` (newsPopup).
    //
    // Přibylo s texty z kódu (docs/cms/00-plan.md, E):
    // `global.kontaktni-okno` (kontaktní okno — položky klíčované popiskem:
    // hlavička, nadpis, témata `tema.*`, věty po odeslání se zástupcem
    // `{email}`; souhlas pod formulářem zůstává v kódu; nový klíč, protože
    // `global.kontakt` je osiřelý blok ze Sanity s jinými texty),
    // `global.nenalezeno` (stránka 404: `title`, `body`, položky `odkaz.domu`
    // a `odkaz.obchod` — z košíku), `global.produkt` (společné texty stránek
    // výrobku: `doprava.*`, `galerie.*`, `vyprodano.*` se zástupcem `{kus}`,
    // `dalsi.*` — viz poznámka u `textPages`), `global.paticka-odkazy`
    // (patička: názvy skupin `skupina.*`, nadpis `stazeni` / `stazeni.pdf`,
    // věta za rokem `copyright` — vlastní blok, protože `items` bloku
    // `global.paticka` čte údaje obchodníka pozicí).
    //
    // Druhé kolo (položky klíčované popiskem, k dosavadním přibyly — staré
    // popisky beze změny):
    // `global.produkt` + nákup `nakup.vyber`, `nakup.pridat`, `nakup.pridavame`,
    // `nakup.pridano`, `nakup.v-kosiku`, `nakup.balne`; volba `volba.stitek`,
    // `volba.provedeni`; značky pod nákupem `znacky.baleni`, `znacky.rucne`,
    // `znacky.atelier`; recenze `recenze.oboci`, `recenze.nadpis` (konec
    // v `note`), `recenze.text`, `recenze.prihlaseni` (text o ověřování
    // recenzí zůstává v kódu; stav „Na objednávku / Skladem…", dobírka, režim
    // úpravy objednávky a zakázka taky),
    // `global.kontaktni-okno` + popisky a vzory polí `pole.jmeno`,
    // `pole.jmeno.vzor`, `pole.email`, `pole.email.vzor`, `pole.telefon`,
    // `pole.telefon.vzor`, `pole.zprava`, `pole.zprava.vzor`, tlačítko
    // `odeslat`, nápověda `posunout` („(povinné)" u polí drží kód — říká, co
    // formulář vyžaduje),
    // `global.newsletter` + položky `odeslano` a `chyba` (věty pod formulářem
    // v patičce; `accent` toho bloku zůstává poziční, jak ho čte patička),
    // `global.kosik` (košík napříč webem: panel v menu `panel.*`, doprava
    // zdarma `doprava.*` — částky počítá kód —, výzva k propojení košíku
    // s účtem `propojeni.*`),
    // `global.hledani` (hledání v menu: `prochazet`, `nic`, `prazdne`,
    // `prazdne.tlacitko`).
    //
    // `global.kontakty` (2. 11. 2026) — kontaktní e-maily, položky klíčované
    // popiskem: `email.dotazy` (obecné otázky: kontaktní okno, patička,
    // newsletter, účet) a `email.objednavky` (objednávka, zakázka, úprava,
    // reklamace, odstoupení, platba, poukaz). Zálohy a čtečka
    // v `@lib/constants/contact`; vlastní blok, protože `items` bloku
    // `global.paticka` se čtou pozicí. Právní dokumenty berou dál
    // `seller.email` z administrace — to je identita prodávající, ne kontakt.
    globals: defineGlobals({ copy: 'global', sources: {} }),
})
