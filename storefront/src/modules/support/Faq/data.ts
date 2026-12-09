import type { CopyBlock, FaqCategory, FaqQuestion } from "@lib/util/site-copy"

/**
 * Časté otázky — zdroj dat stejný jako dřív na `/dotazy` (`@modules/dotazy/FAQ`):
 *
 * 1. Studio, sekce FAQ (`getFaq()` — kategorie = dokument, otázky uvnitř;
 *    záložně staré dokumenty `qna`). Pořadí čipů = pořadí kategorií, pak
 *    jména, která nesou otázky a kategorie k nim chybí.
 * 2. Bez nich výchozí seznam v kódu (prototyp 08, `FAQ`), jehož znění přepisuje
 *    blok `dotazy.otazky` (`questions[]`, párováno pozicí — jako dřív);
 *    otázky bloku navíc se přidají bez kategorie (jen pod „Vše").
 *
 * Odpovědi používají značku právních textů (`renderInline`): prázdný řádek =
 * odstavec, `**tučně**`, `[odkaz](/cesta)`, `{{fakt}}`.
 *
 * Bez "use client" — čte to serverová stránka (hledání na Podpoře) i klient.
 */

export type FaqEntry = {
  /** Kotva otázky (`/dotazy#<id>`). */
  id: string
  /** Jméno kategorie; prázdné = jen pod „Vše". */
  category: string
  question: string
  answer: string
  /** Dokument ze Studia (anotace `editableDoc`), jinak null. */
  doc: FaqQuestion | null
  /** Pozice v bloku `dotazy.otazky` (anotace v místě), jinak -1. */
  cmsIndex: number
}

export type FaqData = { chips: string[]; list: FaqEntry[] }

/** Prototyp 08 (`FAQ`), odkazy převedené na routy obchodu. */
export const FALLBACK_FAQ: [string, string, string][] = [
  ["E-shop", "Jak vyberu správnou velikost?", "Trička a mikiny mají volnější střih. Když si nejsi jistý(á), vezmi svou běžnou velikost — na trénink je volnější lepší. Na tréninku si můžeš vzorky vyzkoušet."],
  ["E-shop", "Kdy mi přijde objednávka?", "Zboží skladem odesíláme do 2 pracovních dnů od zaplacení. Přes Balíkovnu nebo poštu je doma obvykle další den. Víc v [Doprava a platba](/doprava-a-platba)."],
  ["E-shop", "Můžu zboží vrátit?", "Ano, do 14 dnů bez udání důvodu. Vyplň [formulář pro odstoupení](/odstoupeni-od-smlouvy) a pošli zboží zpět, nebo ho vrať trenérovi na tréninku."],
  ["E-shop", "Jak reklamuju vadné zboží?", "Přes [reklamační formulář](/reklamacni-protokol) — přilož fotku vady. Vyřídíme do 30 dnů, většinou do týdne."],
  ["Kroužky", "Od kolika let můžou děti trénovat?", "Mini parkour je pro děti od 6 let, Junior od 10, Teens od 15. Na první trénink můžeš přijít zdarma na zkoušku."],
  ["Kroužky", "Co když dítě nemůže přijít?", "Omluv ho v účtu v sekci Tréninky nejpozději 2 hodiny předem — dostaneš náhradu na jiný trénink do konce pololetí."],
  ["Kroužky", "Co s sebou na trénink?", "Pohodlné oblečení, sálovky nebo běžecké boty s měkkou podrážkou, pití. Šperky a hodinky nech doma."],
  ["Kroužky", "Je parkour bezpečný?", "Učíme od základů — dopady, kotouly, kontrola těla. Skupiny jsou max. 12 dětí na trenéra a každý trenér má kurz první pomoci."],
  ["Tábory", "Kdy se otevírají přihlášky na tábory?", "Na letní tábory obvykle v lednu. Členové se můžou přihlásit o týden dřív — zapni si upozornění v Nastavení účtu."],
  ["Tábory", "Co když tábor musíme zrušit?", "Víc než 30 dní předem vrátíme vše kromě zálohy 500 Kč. Přesné storno podmínky jsou v [obchodních podmínkách](/smluvni-podminky)."],
  ["Tábory", "Jaké dokumenty potřebujeme?", "Posudek o zdravotní způsobilosti (platí 2 roky), prohlášení o bezinfekčnosti a kopii kartičky pojišťovny. Nahraješ je v účtu."],
  ["Platby a pojišťovny", "Jak získám příspěvek od pojišťovny?", "V účtu v sekci Pojišťovny si vystavíš potvrzení o úhradě nebo nahraješ formulář své pojišťovny a my ho potvrdíme. Většina pojišťoven přispívá několik set korun ročně."],
  ["Platby a pojišťovny", "Může kurzovné zaplatit zaměstnavatel?", "Ano, vystavíme fakturu na firmu (FKSP, benefity). Zapni si to v Nastavení účtu → fakturace."],
  ["Platby a pojišťovny", "Do kdy mám zaplaceno?", "V účtu v sekci Platby uvidíš u každého dítěte pruh se zaplacenými měsíci a datum, do kdy je kurzovné uhrazené."],
  ["Účet", "Zapomněl(a) jsem heslo.", "Na přihlášení klikni na „Zapomenuté heslo“, pošleme ti odkaz pro nastavení nového. Platí 30 minut."],
  ["Účet", "Můžu mít v účtu víc dětí?", "Ano, jeden účet je pro celou rodinu. Každé dítě má vlastní tréninky, platby i potvrzení."],
]

/** Kotva z textu otázky: „Můžu zboží vrátit?" → `muzu-zbozi-vratit`. */
export const slugify = (text: string): string =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "otazka"

/** Jedinečné kotvy v pořadí seznamu. */
const uniqueIds = (list: FaqEntry[]): FaqEntry[] => {
  const seen = new Set<string>()
  return list.map((entry) => {
    let id = entry.id
    for (let n = 2; seen.has(id); n++) id = `${entry.id}-${n}`
    seen.add(id)
    return id === entry.id ? entry : { ...entry, id }
  })
}

export function resolveFaq(
  cms: { questions: FaqQuestion[]; categories: FaqCategory[] },
  texts?: CopyBlock | null
): FaqData {
  if (cms.questions.length) {
    const chips = cms.categories.map((category) => category.nazev)
    for (const q of cms.questions) {
      if (q.kategorie && !chips.includes(q.kategorie)) chips.push(q.kategorie)
    }
    const list = cms.questions.map<FaqEntry>((q) => ({
      id: slugify(q.question),
      category: q.kategorie || "",
      question: q.question,
      answer: q.answer,
      doc: q,
      cmsIndex: -1,
    }))
    return { chips, list: uniqueIds(list) }
  }

  const blockQuestions = texts?.questions ?? []
  const count = Math.max(FALLBACK_FAQ.length, blockQuestions.length)
  const list: FaqEntry[] = []
  for (let i = 0; i < count; i++) {
    const base = FALLBACK_FAQ[i]
    const cms = blockQuestions[i]
    const question = cms?.question?.trim() || base?.[1] || ""
    const answer = cms?.answer?.trim() || base?.[2] || ""
    if (!question || !answer) continue
    list.push({
      id: slugify(question),
      category: base?.[0] ?? "",
      question,
      answer,
      doc: null,
      cmsIndex: cms ? i : -1,
    })
  }
  const chips: string[] = []
  for (const entry of list) {
    if (entry.category && !chips.includes(entry.category)) chips.push(entry.category)
  }
  return { chips, list: uniqueIds(list) }
}

/** Odpověď jako prostý text (hledání) — bez značek odkazů, tučného a `{{…}}`. */
export const plainAnswer = (text: string): string =>
  text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/\{\{[^}]*\}\}/g, "")
    .replace(/\[\[DOPLNIT:[^\]]*\]\]/g, "")
