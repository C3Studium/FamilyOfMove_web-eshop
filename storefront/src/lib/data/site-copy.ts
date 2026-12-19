import "server-only"

import { draftMode } from "next/headers"
import {
  documentId,
  getSiteCopy,
  readEditable,
  readerFor,
  stringValue,
} from "@c3studium/valecms/server/site"
import { BUTTON_PREFIX, itemFieldPath, itemValue, paragraphs } from "@lib/util/site-copy"
import type { CopyBlocks, CopyButton, CopyFile, CopyPage, FaqCategory, FaqQuestion } from "@lib/util/site-copy"
import {
  CONTACT_EMAILS_BLOCK,
  contactEmailsFrom,
  type ContactEmails,
} from "@lib/constants/contact"

/**
 * Redakční texty a fotky webu — z ValeCMS, ne ze Sanity.
 *
 * Jediné místo, kudy se do stránek dostane obsah, který nespravuje Medusa.
 * Produkty, ceny, sklad, objednávky, kurzy a rezervace jsou Medusa a berou se
 * dál přes ostatní moduly v `@lib/data`; tohle je hero, uvítací texty, kontakt
 * a mapa.
 *
 * ## Proč přes vlastní modul, a ne `getSiteCopy` přímo ve stránce
 *
 * Kvůli dvěma věcem, které by se jinak opisovaly do každé stránky:
 *
 * - **Výpadek CMS nesmí shodit web.** Když je databáze nedostupná, vrátí se
 *   prázdno a komponenty se vykreslí se svými zabudovanými zálohami. Stejné
 *   rozhodnutí, jaké dělá middleware u regionů — degradovat, ne spadnout.
 * - **Klíče bloků na jednom místě.** `index.hero` je smlouva mezi migrací
 *   (`scripts/migrate-sanity-to-cms.mjs`), konfigurací webu
 *   (`src/lib/valecms.config.ts`) a komponentou. Rozházené po stránkách by
 *   se ta trojice rozešla při prvním přejmenování.
 *
 * Tvar bloku a čtečky nad ním bydlí v `@lib/util/site-copy`, protože je
 * potřebují i klientské komponenty — tenhle modul je serverový.
 */

export type { CopyBlock, CopyBlocks, CopyImage, CopyPage } from "@lib/util/site-copy"

const EMPTY: CopyBlocks = {}

/**
 * Bloky jedné stránky, klíčované podle `key` (`index.hero`, `global.mapa`…).
 *
 * Nikdy nevyhodí. Stránka, která se nedá načíst, je pořád stránka — jen s tím,
 * co mají komponenty napevno.
 */
/**
 * Jsme uvnitř náhledu Studia?
 *
 * Náhled zapíná draft cookie (`/api/studio/preview`), a jen tehdy se čtou
 * koncepty. Má to jeden důsledek, na kterém stojí vizuální editace: čtečka
 * konceptů připojí ke každému bloku `id` dokumentu, ze kterého přišel, a bez
 * toho `id` nemá `editable()` co napsat na element — překryv by pak neměl co
 * chytit pod kurzorem.
 *
 * Mimo náhled tedy čteme publikované a `id` je null. To není nedostatek, ale
 * záměr: veřejné HTML nemá nést nic o editaci.
 */
export const getPageCopy = async (page: CopyPage): Promise<CopyBlocks> => {
  /*
   * `draftMode()` schválně MIMO try/catch.
   *
   * Je to dynamické API: jeho zavolání má stránku přepnout na vykreslení za
   * běhu, a Next to dělá vyhozením vlastní výjimky, kterou sám o patro výš
   * chytá. Obalit ho `try/catch` znamená tu výjimku spolknout — stránka
   * zůstane předgenerovaná, `isEnabled` je navždy false, čte se publikovaná
   * verze bez `id` dokumentů, a `editable()` v komponentách proto nemá co
   * napsat. Ve Studiu se to projeví jako „0 upravitelných prvků" na stránce,
   * která se jinak vykresluje správně — a hledá se to úplně jinde.
   *
   * Guard níž je jen kolem čtení z databáze, kam patří.
   */
  const preview = (await draftMode()).isEnabled

  try {
    const blocks = await getSiteCopy(
      preview ? { page, read: readEditable } : { page }
    )
    return (blocks ?? EMPTY) as CopyBlocks
  } catch (error) {
    console.error(`[cms] Obsah stránky "${page}" se nepodařilo načíst.`, error)
    return EMPTY
  }
}

/**
 * Bloky stránky i globální dohromady.
 *
 * Patička a kontakt visí pod každou routou, takže je stránka potřebuje spolu
 * se svými — a dva `await` v každé komponentě je přesně to opakování, kterému
 * se tenhle modul vyhýbá. Vlastní bloky stránky mají přednost, kdyby se klíč
 * někdy potkal.
 */
export const getPageCopyWithGlobal = async (
  page: Exclude<CopyPage, "global">
): Promise<CopyBlocks> => {
  const [own, global] = await Promise.all([
    getPageCopy(page),
    getPageCopy("global"),
  ])
  return { ...global, ...own }
}

/* -------------------------------------------------------------- tlačítka -- */

/**
 * Tlačítka z CMS, do téže mapy jako bloky.
 *
 * ## Proč do stejné mapy, a ne jako druhý prop
 *
 * Stránky dnes načtou obsah jednou a pošlou ho dolů jako `copy`; komponenty si
 * z něj berou svůj blok podle klíče. Druhý prop by tuhle trasu zdvojil — a
 * musel by projít každou mezikomponentou, která dnes jen podává `copy` dál.
 * Tlačítka proto bydlí v téže mapě pod prefixem `tlacitko.`, kde se nemají jak
 * potkat s klíči bloků.
 *
 * ## Proč vlastní čtečka, a ne `sources` v konfiguraci
 *
 * `sources` se čtou přes `getPageContent(route)`, což je jiná trasa, než jakou
 * tenhle web používá (`getSiteCopy` přes `getPageCopy`). Přepnout na ni znamená
 * přepsat čtení na všech stránkách kvůli deseti tlačítkům. `readerFor` je
 * tatáž čtečka, kterou `getPageContent` uvnitř používá — jen zavolaná přímo.
 *
 * Tlačítko je jeden záznam pro celý web: „Prohlédnout výrobky" stojí na úvodní
 * stránce, v „O mně" i ve „Výrobě" a má být na jednom místě. Proto se načítají
 * všechna, bez ohledu na stránku.
 */
export const getButtons = async (): Promise<Record<string, CopyButton>> => {
  // Stejný důvod jako u `getPageCopy` výš: `draftMode()` je dynamické API a
  // musí zůstat MIMO try/catch, jinak se spolkne bailout a stránka zůstane
  // předgenerovaná — bez `id` a tím i bez editovatelnosti.
  const preview = (await draftMode()).isEnabled

  try {
    /*
     * `readerFor` je v deklaracích knihovny `(): unknown`, takže se tvar musí
     * doplnit tady. Není to obcházení kontroly — čtečka opravdu vrací pole
     * těl dokumentů, jen to typy zatím neříkají. (Nahlášeno autorovi.)
     */
    const read = readerFor({ draft: preview }) as (options: {
      type: string
      sort?: { field: string; direction: "asc" | "desc" }
      perPage?: number
    }) => Promise<Record<string, unknown>[]>

    const rows = await read({
      type: "tlacitko",
      sort: { field: "data.klic", direction: "asc" },
      perPage: 100,
    })

    const out: Record<string, CopyButton> = {}
    for (const data of rows) {
      const klic = stringValue(data.klic).trim()
      if (!klic) continue
      out[BUTTON_PREFIX + klic] = {
        id: documentId(data),
        klic,
        label: stringValue(data.label),
        href: stringValue(data.href),
      }
    }
    return out
  } catch (error) {
    console.error("[cms] Tlačítka se nepodařilo načíst.", error)
    return {}
  }
}

/**
 * Bloky stránky, globální bloky a tlačítka — jedna mapa, jeden `await`.
 *
 * Tohle je to, co stránky volají. `getPageCopyWithGlobal` zůstává vedle pro
 * volající, kteří tlačítka nepotřebují.
 */
export const getPageContentFull = async (
  page: Exclude<CopyPage, "global">
): Promise<CopyBlocks> => {
  const [blocks, buttons] = await Promise.all([
    getPageCopyWithGlobal(page),
    getButtons(),
  ])
  return { ...blocks, ...(buttons as unknown as CopyBlocks) }
}

/* --------------------------------------------------------------- dotazy -- */

type DocReader = (options: {
  type: string
  sort?: { field: string; direction: "asc" | "desc" }
  perPage?: number
}) => Promise<Record<string, unknown>[]>

type FaqData = { questions: FaqQuestion[]; categories: FaqCategory[] }

/**
 * FAQ ze Studia — dokumenty typu `faq`: jedna kategorie = jeden dokument,
 * otázky uvnitř (pole `otazky`). Vrací otázky v pořadí kategorií a pořadí
 * v seznamu a kategorie jako čipy.
 *
 * Dokud žádná kategorie FAQ není (před převodem `scripts/seed-faq.mjs`),
 * čtou se staré dokumenty `qna` + `qnaKategorie`; bez nich stránka spadne
 * na seznam v kódu (FAQBody). Nikdy nevyhodí.
 *
 * `readerFor` přímo jako `getButtons`; v náhledu čte koncepty (to jediné
 * připojuje `id`, na kterém visí popup `editableDoc`).
 */
export const getFaq = async (): Promise<FaqData> => {
  // `draftMode()` MIMO try/catch — viz `getPageCopy` výš.
  const preview = (await draftMode()).isEnabled
  const read = readerFor({ draft: preview }) as DocReader
  const poradiOf = (data: Record<string, unknown>) =>
    typeof data.poradi === "number" ? data.poradi : 0

  /*
   * Současný tvar (15. 11. 2026): kategorie (`faqKategorie`) zvlášť, otázky
   * (`faqOtazka`) s kategorií vybranou odkazem. Otázka bez platné kategorie
   * se neztratí — spadne pod „Vše".
   */
  try {
    const [catRows, qRows] = await Promise.all([
      read({ type: "faqKategorie", sort: { field: "data.poradi", direction: "asc" }, perPage: 100 }),
      read({ type: "faqOtazka", sort: { field: "data.poradi", direction: "asc" }, perPage: 300 }),
    ])
    if (qRows.length) {
      const categories = catRows
        .map((data) => ({ id: documentId(data), nazev: stringValue(data.nazev).trim(), poradi: poradiOf(data) }))
        .filter((row) => row.nazev)
      const byId = new Map(categories.map((cat, index) => [cat.id, { ...cat, index }]))
      const questions: FaqQuestion[] = qRows
        .map((data) => {
          const ref = (data.kategorie ?? null) as { _ref?: string } | null
          const cat = ref?._ref ? byId.get(ref._ref) : undefined
          return {
            id: documentId(data) ?? stringValue(data.question),
            docId: documentId(data),
            docType: "faqOtazka" as const,
            question: stringValue(data.question).trim(),
            answer: stringValue(data.answer).trim(),
            kategorie: cat?.nazev ?? "",
            poradi: (cat ? cat.index : 999) * 1000 + poradiOf(data),
          }
        })
        .filter((row) => row.question)
        .sort((a, b) => a.poradi - b.poradi)
      return { questions, categories }
    }
  } catch (error) {
    console.error("[cms] FAQ (kategorie + otázky) se nepodařilo načíst.", error)
  }

  try {
    const rows = await read({ type: "faq", sort: { field: "data.poradi", direction: "asc" }, perPage: 100 })
    const categories = rows
      .map((data) => ({ data, id: documentId(data), nazev: stringValue(data.nazev).trim(), poradi: poradiOf(data) }))
      .filter((row) => row.nazev)
    if (categories.length) {
      const questions: FaqQuestion[] = []
      for (const category of categories) {
        const list = Array.isArray(category.data.otazky) ? (category.data.otazky as Record<string, unknown>[]) : []
        list.forEach((item, index) => {
          const question = stringValue(item?.question).trim()
          if (!question) return
          questions.push({
            id: `${category.id ?? category.nazev}:${index}`,
            docId: category.id,
            docType: "faq",
            question,
            answer: stringValue(item?.answer).trim(),
            kategorie: category.nazev,
            poradi: category.poradi * 1000 + index,
          })
        })
      }
      return {
        questions,
        categories: categories.map(({ id, nazev, poradi }) => ({ id, nazev, poradi })),
      }
    }
  } catch (error) {
    console.error("[cms] FAQ se nepodařilo načíst.", error)
  }

  // Záloha: staré typy z doby před sloučením (15. 11. 2026).
  try {
    const [rows, catRows] = await Promise.all([
      read({ type: "qna", sort: { field: "data.poradi", direction: "asc" }, perPage: 200 }),
      read({ type: "qnaKategorie", sort: { field: "data.poradi", direction: "asc" }, perPage: 100 }),
    ])
    return {
      questions: rows
        .map((data) => ({
          id: documentId(data) ?? stringValue(data.question),
          docId: documentId(data),
          docType: "qna" as const,
          question: stringValue(data.question).trim(),
          answer: stringValue(data.answer).trim(),
          kategorie: stringValue(data.kategorie).trim(),
          poradi: poradiOf(data),
        }))
        .filter((row) => row.question),
      categories: catRows
        .map((data) => ({ id: documentId(data), nazev: stringValue(data.nazev).trim(), poradi: poradiOf(data) }))
        .filter((row) => row.nazev),
    }
  } catch {
    return { questions: [], categories: [] }
  }
}

/* -------------------------------------------------- soubory ke stažení -- */

/**
 * Dokumenty ke stažení pro jednu stránku (typ `soubor`).
 *
 * Řadí se podle `poradi`, při shodě podle názvu — pořadí vzniku je pořadí,
 * kterému nikdo nerozumí a které se změní při každém přenahrání souboru.
 *
 * Nikdy nevyhodí. Stránka bez seznamu souborů je pořád stránka; právní text
 * se má zobrazit, i když se knihovna médií nedovolá.
 */
export const getFiles = async (page: string): Promise<CopyFile[]> => {
  // `draftMode()` MIMO try/catch — viz `getPageCopy` výš.
  const preview = (await draftMode()).isEnabled

  try {
    const read = readerFor({ draft: preview }) as (options: {
      type: string
      perPage?: number
    }) => Promise<Record<string, unknown>[]>

    const rows = await read({ type: "soubor", perPage: 100 })

    return rows
      .filter((row) => stringValue(row.stranka) === page)
      .map((row) => {
        /*
         * Pole typu `file` drží buď celý snímek z knihovny, nebo jen její
         * identifikátor — schéma připouští obojí (`check` v core/fieldTypes).
         * Řetězec sám o sobě adresu nenese, takže z něj odkaz nepostavíme
         * a soubor se přeskočí; je to stav, který vznikne jen ručním
         * zásahem do dat, ne prací ve Studiu.
         */
        const file = row.soubor as Record<string, unknown> | string | null
        const asset = typeof file === "object" && file ? file : null
        return {
          id: documentId(row),
          nazev: stringValue(row.nazev),
          popis: stringValue(row.popis),
          url: stringValue(asset?.url),
          mime: stringValue(asset?.mime),
          size: Number(asset?.size ?? 0),
          poradi: Number(row.poradi ?? Number.MAX_SAFE_INTEGER),
        }
      })
      .filter((file) => file.url)
      .sort((a, b) => a.poradi - b.poradi || a.nazev.localeCompare(b.nazev, "cs"))
      .map(({ poradi, ...file }) => file)
  } catch (error) {
    console.error(`[cms] Soubory pro "${page}" se nepodařilo načíst.`, error)
    return []
  }
}

/* ------------------------------------------------------------------- 404 -- */

/**
 * Texty stránky „Stránka nenalezena" — blok `global.nenalezeno`.
 *
 * `not-found.tsx` je v aplikaci pětkrát (kořen, hlavní web, košík, pokladna,
 * rychlý nákup) a každý má jiné rozvržení, ale tatáž slova. Proto jedna
 * čtečka se zálohami tady, ne pět kopií vět v pěti souborech: nadpis
 * (`title`), věta (`body`) a dva odkazy jako položky klíčované popiskem —
 * domů (`odkaz.domu`) a z košíku do obchodu (`odkaz.obchod`). Položky, ne
 * pozice v `accent`: CMS z něj prázdné vyhazuje a odkazy by si vyměnily text.
 * `doc` je `id` bloku a `fields` cesty k polím pro anotace (mimo náhled null).
 */
export const getNotFoundCopy = async () => {
  const block = (await getPageCopy("global"))["global.nenalezeno"]
  return {
    doc: block?.id ?? null,
    title: block?.title?.trim() || "Stránka nenalezena",
    message:
      block?.bodyText?.trim() ||
      "Tuhle stránku jsme nenašli. Možná se přesunula, nebo tu nikdy nebyla.",
    home: itemValue(block, "odkaz.domu")?.trim() || "Zpět na úvodní stránku",
    store: itemValue(block, "odkaz.obchod")?.trim() || "Zpět do obchodu",
    fields: {
      home: itemFieldPath(block, "odkaz.domu"),
      store: itemFieldPath(block, "odkaz.obchod"),
    },
  }
}

/* ------------------------------------------------------ kontaktní e-maily -- */

/**
 * Kontaktní e-maily — blok `global.kontakty` (`email.dotazy`,
 * `email.objednavky`), zálohy v `@lib/constants/contact`.
 *
 * Pro serverové komponenty a server actions (hlášky v `@lib/data/*`).
 * Klientské komponenty je berou z `useContactEmails()` — layouty skupin je
 * tam podají z téhož čtení. Nikdy nevyhodí: `getPageCopy` při výpadku CMS
 * vrátí prázdno a `contactEmailsFrom` zálohy.
 */
export const getContactEmails = async (): Promise<ContactEmails> =>
  contactEmailsFrom((await getPageCopy("global"))[CONTACT_EMAILS_BLOCK])

/* ------------------------------------------------------------------- SEO -- */

/*
 * Značka, kterou ke každému titulku přidá kořenový layout (`template`
 * „%s | Family of Move"). Ve Studiu ji někdo napíše na konec, někdo na
 * začátek („Family of Move | Obchod") — oboje by se zdvojilo, takže se
 * z textu z CMS uřízne z kterékoli strany, s kterýmkoli běžným oddělovačem.
 */
const BRAND = "Family of Move"
const BRAND_SEP = "[|·–—-]"
const BRAND_LEADING = new RegExp(`^\\s*${BRAND}\\s*${BRAND_SEP}\\s*`, "iu")
const BRAND_TRAILING = new RegExp(`\\s*${BRAND_SEP}\\s*${BRAND}\\s*$`, "iu")
const BRAND_ONLY = new RegExp(`^\\s*${BRAND}\\s*$`, "iu")

/**
 * Titulek a popis stránky pro vyhledávače — z bloku `<stránka>.seo`.
 *
 * `title` bloku je titulek stránky, první odstavec `body` popis pod ním ve
 * výsledcích hledání. Prázdný blok (nebo výpadek CMS) = hodnoty z kódu, které
 * stránka předá jako `fallback` — tytéž, které tu dřív stály natvrdo.
 *
 * Kořenový layout k titulku sám připojí „| Family of Move" (`template`).
 * Kdo značku ve Studiu napíše taky (na začátek nebo na konec), dostal by ji
 * dvakrát, takže se z textu z CMS uřízne (BRAND_LEADING / BRAND_TRAILING).
 * Titulek, který je JEN značka, jde jako `absolute` — jinak by z něj bylo
 * „Family of Move | Family of Move". Úvodní stránka je značka sama
 * a jde jako `absolute` vždycky — tam se píše celý titulek.
 *
 * Volá se z `generateMetadata`, tedy zvlášť od vykreslení stránky — jedno
 * čtení CMS navíc na požadavek. Za to je SEO text tam, kde ho majitelka upraví,
 * a ne v kódu.
 */
export const getPageSeo = async (
  page: Exclude<CopyPage, "global">,
  fallback: { title: string; description: string; absolute?: boolean }
): Promise<{ title: string | { absolute: string }; description: string }> => {
  const block = (await getPageCopy(page))[`${page}.seo`]

  const cmsTitle = block?.title?.trim() || ""
  const description =
    paragraphs(block)[0]?.trim() || block?.bodyText?.trim() || fallback.description

  if (fallback.absolute) {
    return { title: { absolute: cmsTitle || fallback.title }, description }
  }
  if (BRAND_ONLY.test(cmsTitle)) {
    return { title: { absolute: BRAND }, description }
  }

  const title =
    cmsTitle.replace(BRAND_LEADING, "").replace(BRAND_TRAILING, "").trim() || fallback.title
  return { title, description }
}
