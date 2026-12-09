"use client"

import { editable, editableDoc, editableLink } from "@c3studium/valecms/edit"
import type { CopyBlock, FaqCategory, FaqQuestion } from "@lib/util/site-copy"
import ContactTrigger from "@modules/layout/ContactDialog/trigger"
import { AnimatePresence, motion, type Easing, type Variants } from "framer-motion"
import Image from "next/image"
import { useEffect, useMemo, useState, type ReactNode } from "react"

import { easeReveal } from "@lib/motion-tokens"
import { scrollWithLenis } from "@lib/helpers/scrollWithLenis"
import { LEGAL_FAQ, legalFaqAnswerText } from "@lib/legal/faq"
import { useLegalFacts } from "@lib/legal/facts-context"
import { renderInline } from "@lib/legal/inline"

/*
 * Kategorie je řetězec, ne výčet: přicházejí z CMS (bloky `dotazy.kategorie-*`),
 * takže jich může být kolik chce a jmenují se, jak chce redaktor. Pevná pětice
 * níž zůstává jako záloha pro stav, kdy v CMS žádná kategorie není.
 */
type Category = string

const fallbackCategories: { id: Category; label: string }[] = [
    { id: "vse", label: "Vše" },
    { id: "zakazka", label: "Zakázková výroba" },
    { id: "produkty", label: "Produkty" },
    { id: "doprava", label: "Doprava a vrácení" },
    { id: "kurzy", label: "Kurzy" },
]

const faq = [
    {
        id: "vyroba-na-zakazku",
        category: "zakazka" as Category,
        title: "vyrábíte na zakázku?",
        desc: "Ano, ráda. Dělám zakázky pro jednotlivce, do interiérů i na menší architektonické projekty. Vždycky si to nejdřív spolu ujasníme — rozměr, povrch, termín i cenu.",
    },
    {
        id: "prubeh-zakazky",
        category: "zakazka" as Category,
        title: "Jak probíhá zakázková výroba?",
        desc: "Nejdřív si popovídáme, pak vám pošlu návrh, cenu a přibližný termín. Když odsouhlasíte, pustím se do práce — modelování, sušení, první výpal, glazování a závěrečný výpal. Průběžně vám dávám vědět, jak to jde.",
    },
    {
        id: "delka-vyroby",
        category: "zakazka" as Category,
        title: "Jak dlouho trvá výroba na zakázku?",
        desc: "Většinou šest až deset týdnů — podle toho, jak je to velké a kolik toho mám v peci. Hlína musí pomalu vyschnout a projít dvěma výpaly, spěchat se nedá. Přesný termín si vždycky domluvíme předem.",
    },
    {
        id: "dostupnost",
        category: "produkty" as Category,
        title: "Kdy bude vyprodaný produkt znovu dostupný?",
        desc: "Menší série doplňuju průběžně, ale každý kus vypadá trochu jinak. U výrobku si můžete nechat poslat upozornění, až bude znovu skladem — nebo mi napište a řeknu vám, kdy to plánuju.",
    },
    {
        id: "rucni-vyroba",
        category: "produkty" as Category,
        title: "Jsou všechny produkty ručně vyráběné?",
        desc: "Ano, všechno. Každý kus dělám ručně v provozovně. Drobné rozdíly v kresbě, odstínu nebo rozměru nejsou vada — podle nich poznáte ruční práci.",
    },
    {
        id: "baleni",
        category: "doprava" as Category,
        title: "Jak výrobky balíte pro bezpečnou přepravu?",
        desc: "Každý kus obalíme několika vrstvami a uložíme do pevné krabice tak, aby se v ní nemohl hýbat. Kde to jde, používáme výplně, které se dají použít znovu nebo vytřídit.",
    },
    {
        id: "poskozena-zasilka",
        category: "doprava" as Category,
        title: "Jak postupovat, když zásilka dorazí poškozená?",
        desc: "Vyfoťte prosím balík i poškozený kus a ozvěte se nám s číslem objednávky — čím dřív, tím líp, ale žádná krátká lhůta pro vás neplatí. Domluvíme se na výměně nebo opravě, a když to nejde, vrátíme peníze. U České pošty nic reklamovat nemusíte, to vyřídíme my.",
    },
    {
        id: "vraceni",
        category: "doprava" as Category,
        title: "Mohu produkt vrátit nebo vyměnit?",
        desc: "Výrobek z běžné nabídky můžete vrátit bez udání důvodu do 14 dnů od převzetí. Zakázkové kusy dělané přímo podle vašeho zadání vrátit nejde — pokud ovšem mají vadu, reklamujete je jako každé jiné zboží.",
    },
    {
        id: "kurzy-pro-skoly",
        category: "kurzy" as Category,
        title: "Pořádáte kurzy pro školy nebo soukromé skupiny?",
        desc: "Ano. Program i délku přizpůsobím věku a zkušenostem skupiny. Napište mi, kolik vás bude a kdy by se vám to hodilo, a připravím konkrétní nabídku.",
    },
    {
        id: "kontakt",
        category: "vse" as Category,
        title: "Jak vás mohu kontaktovat?",
        desc: "Nejrychleji přes kontaktní formulář, nebo mi zavolejte na +420 000 000 000. Odpovídám zpravidla do dvou pracovních dnů; když stojím u pece, může to trvat o kousek déle.",
    },
]

/*
 * Právní otázky (zakázky, kurzy, poukazy, bezpečnost, rozbitá zásilka) jsou od
 * 15. 11. 2026 ve Studiu jako běžné otázky — kategorie = název skupiny. Tady
 * jen jako záloha pro stav bez CMS, ve stejných kategoriích jako ve Studiu.
 */
const fallbackCategoryId = (title: string): Category =>
    fallbackCategories.find((item) => item.label === title)?.id ?? title

const allFallbackCategories: { id: Category; label: string }[] = [
    ...fallbackCategories,
    ...LEGAL_FAQ.filter((group) => !fallbackCategories.some((item) => item.label === group.title)).map(
        (group) => ({ id: group.title, label: group.title })
    ),
]

const fallbackFaq = [
    ...faq,
    ...LEGAL_FAQ.flatMap((group) =>
        group.items.map((item) => ({
            id: item.id,
            category: fallbackCategoryId(group.title),
            title: item.question,
            desc: legalFaqAnswerText(item),
        }))
    ),
]

/** Staré kotvy právní sekce (`/dotazy#faq-kurzy`) → kategorie stejného jména. */
const categoryForHash = (hash: string): string | null =>
    LEGAL_FAQ.find((group) => `#${group.id}` === hash)?.title ?? null

/** Text odpovědi pro hledání — bez značek odkazů, tučného a `{{…}}`. */
const plainAnswer = (text: string) =>
    text
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\*\*/g, "")
        .replace(/\{\{[^}]*\}\}/g, "")

type ActiveState = string | null

export default function FAQBody({
    block,
    texts,
    cmsQuestions = [],
    cmsCategories = [],
    countryCode = "cz",
}: {
    /** Prefix země pro odkazy v právních odpovědích (`/cz/smluvni-podminky`). */
    countryCode?: string
    /** Blok `dotazy.galerie` — fotky. */
    block?: CopyBlock
    /** Blok `dotazy.otazky` — texty kolem seznamu a kontaktní výzva. */
    texts?: CopyBlock
    /**
     * Dokumenty typu `qna` — jedna otázka = jeden dokument, seřazené podle
     * `poradi`. Nová otázka i nová kategorie vznikají ve Studiu v sekci
     * Dotazy; kliknutí na otázku v „upravit kontent" otevře formulář celého
     * dokumentu (`editableDoc`). Dokud žádné nejsou, jede stránka ze
     * seznamu v kódu.
     */
    cmsQuestions?: FaqQuestion[]
    /** Kategorie FAQ (dokumenty `faq`) — znění a pořadí čipů filtru. */
    cmsCategories?: FaqCategory[]
}) {
    /*
     * Fotka u kontaktní výzvy. V bloku `dotazy.galerie` je čtvrtá v pořadí —
     * první tři nese shader nad stránkou a ty se z CMS zatím neberou, protože
     * je načítá WebGL jako textury, ne `next/image`, a cizí doména by
     * potřebovala CORS na bucketu.
     */
    const photo = block?.gallery?.[3]

    const [active, setActive] = useState<ActiveState>(fallbackFaq[0].id)
    const [category, setCategory] = useState<Category>("vse")
    const [query, setQuery] = useState("")

    /*
     * Otázky z CMS, `id` a `category` z kódu.
     *
     * Kategorie filtruje seznam a `id` drží rozbalený panel přes překreslení —
     * obojí je chování stránky, ne text. Do CMS jde znění otázky a odpovědi;
     * páruje se pozicí, protože blok `dotazy.otazky` je psaný ve stejném
     * pořadí jako pole níž (viz scripts/seed-texts.mjs).
     *
     * Otázka, kterou blok nemá, si nechá znění z kódu — seznam tak nikdy
     * nezkrátí ani nezprázdní, ať je v CMS cokoliv.
     */
    /*
     * Dva zdroje, jedna přednost: dokumenty `qna` z CMS, jinak seznam z kódu.
     *
     * Otázka z CMS je celý dokument, takže její anotace není textové pole, ale
     * `editableDoc` — kliknutí v „upravit kontent" otevře popup s formulářem
     * typu: otázka, odpověď, kategorie i pořadí pohromadě.
     *
     * Čipy vznikají z hodnot `kategorie` v pořadí, v jakém je potkávají
     * seřazené otázky — kategorie se tedy řadí tím, že se seřadí otázky, a
     * nová vznikne prostě tím, že ji některá otázka nese. Prázdná `kategorie`
     * nechá otázku jen pod „Vše".
     */
    const fromDocuments = useMemo(() => {
        if (!cmsQuestions.length) return null

        /*
         * Čipy: napřed založené kategorie v jejich pořadí, pak jména, která
         * nesou otázky a kategorie k nim není. Ta druhá půlka je záchranná —
         * překlep v `kategorie` na otázce čip stejně vytvoří (za seřazenými),
         * takže otázka nikdy nezmizí; jen je vidět, že něco nesedí.
         */
        const seen: string[] = cmsCategories.map((cat) => cat.nazev)
        for (const q of cmsQuestions) {
            if (q.kategorie && !seen.includes(q.kategorie)) seen.push(q.kategorie)
        }
        const chips: { id: Category; label: string }[] = [
            { id: "vse", label: "Vše" },
            ...seen.map((name) => ({ id: name, label: name })),
        ]

        const list = cmsQuestions.map((q, index) => ({
            id: q.id ?? `qna-${index}`,
            category: (q.kategorie || "vse") as Category,
            title: q.question,
            desc: q.answer,
            /** Celý dokument — anotace `editableDoc` otevře jeho formulář. */
            doc: q as FaqQuestion | null,
            /* Jen kvůli shodnému tvaru se záložní větví — v téhle se nečtou. */
            cmsDoc: undefined as CopyBlock | undefined,
            cmsIndex: -1,
        }))

        return { chips, list }
    }, [cmsQuestions, cmsCategories])

    const questions = useMemo(() => {
        if (fromDocuments) return fromDocuments.list

        return fallbackFaq.map((item, index) => {
            const cms = texts?.questions?.[index]
            const title = cms?.question?.trim() || item.title
            return {
                ...item,
                title,
                desc: cms?.answer?.trim() || item.desc,
                doc: null as FaqQuestion | null,
                /** Kolikátá je v bloku — pro anotaci překryvu. */
                cmsDoc: texts,
                cmsIndex: index,
            }
        })
    }, [fromDocuments, texts])

    const chips = fromDocuments?.chips ?? allFallbackCategories

    /*
     * Odpověď se vykresluje jako právní texty: prázdný řádek = nový odstavec,
     * `**tučně**`, `[odkaz](/cesta)` a `{{fakt}}` (údaje z admin → Právní údaje).
     * Platí pro otázky ze Studia i pro zálohu z kódu.
     */
    const facts = useLegalFacts()
    const renderAnswer = (text: string): ReactNode =>
        text
            .split(/\n\s*\n/)
            .map((paragraph) => paragraph.trim())
            .filter(Boolean)
            .map((paragraph, index) => (
                <p key={index}>
                    {renderInline(paragraph, {
                        hrefFor: (path) => `/${countryCode}${path}`,
                        placeholderClassName: "faqPlaceholder",
                        facts,
                    })}
                </p>
            ))

    /* `/dotazy#faq-kurzy` (odkaz z podmínek kurzu) → vybraná kategorie Kurzy. */
    useEffect(() => {
        const title = categoryForHash(window.location.hash)
        if (!title) return
        const chip = chips.find((item) => item.label.toLocaleLowerCase("cs") === title.toLocaleLowerCase("cs"))
        if (!chip) return
        setCategory(chip.id)
        scrollWithLenis("#faq-answers", { immediate: true })
        // Jen při příchodu na stránku.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const sectionEyebrow = texts?.accent?.[0]?.trim() || "Odpovědi · 02"
    /* `null` = použij výchozí JSX se zalomením; řetězec z CMS jde bez něj. */
    const sectionTitle = texts?.title?.trim() || null
    const sectionLede =
        texts?.bodyText?.trim() ||
        "Sepsala jsem, na co se lidé ptají nejčastěji — objednávky, výroba, doprava i kurzy. Kdyby tu něco chybělo, napište mi."

    const contactEyebrow = texts?.accent?.[1]?.trim() || "Ještě něco? · 03"
    const contactTitle = texts?.headline?.trim() || "Nenašli jste odpověď?"
    const contactLede =
        texts?.accent?.[2]?.trim() ||
        "Napište mi přímo do provozovny. Ozvu se zpravidla do dvou pracovních dnů."
    const contactCta = texts?.accent?.[3]?.trim() || "Napsat zprávu"
    const contactPhone = texts?.items?.[0]?.value?.trim() || "+420 000 000 000"
    const contactPhoneHref = texts?.items?.[0]?.note?.trim() || "tel:+420 000 000 000"

    const visibleQuestions = useMemo(() => {
        const normalizedQuery = query.trim().toLocaleLowerCase("cs")

        return questions.filter((question) => {
            const matchesCategory = category === "vse" || question.category === category || question.category === "vse"
            const matchesQuery = !normalizedQuery || `${question.title} ${plainAnswer(question.desc)}`.toLocaleLowerCase("cs").includes(normalizedQuery)
            return matchesCategory && matchesQuery
        })
    }, [category, query, questions])

    return (
        <section
            className="FAQBody"
            id="faq-answers"
            data-scroll-section
            data-scroll-label="Odpovědi"
            aria-labelledby="faq-section-title"
        >
            <motion.div
                className="faqIntro"
                initial="hidden"
                whileInView="show"
                viewport={sectionViewport}
                variants={sectionVariants}
            >
                <motion.div variants={faqRevealItem}>
                    <span className="faqEyebrow" {...editable(texts, "accent.0")}>
                        {sectionEyebrow}
                    </span>
                    {/* Zalomení drží jen výchozí znění z kódu; text z CMS se láme sám. */}
                    <h2 id="faq-section-title" {...editable(texts, "title")}>
                        {sectionTitle ?? (
                            <>
                                Na co se ptáte<br />nejčastěji.
                            </>
                        )}
                    </h2>
                </motion.div>
                <motion.p variants={faqRevealItem} {...editable(texts, "body")}>
                    {sectionLede}
                </motion.p>
            </motion.div>

            <motion.div
                className="faqToolbar"
                initial={searchInitial}
                whileInView={searchInView}
                viewport={searchViewport}
                transition={searchTransition}
            >
                <label className="faqSearch">
                    <span>Hledat v otázkách</span>
                    <input
                        type="search"
                        value={query}
                        onChange={(event) => setQuery(event.currentTarget.value)}
                        placeholder="Na co se chcete zeptat?"
                    />
                    <span className="faqSearchIcon" aria-hidden="true" />
                </label>
                <div className="faqCategories" aria-label="Kategorie otázek">
                    {chips.map((item) => (
                        <button
                            type="button"
                            key={item.id}
                            className={category === item.id ? "active" : ""}
                            aria-pressed={category === item.id}
                            onClick={() => setCategory(item.id)}
                        >
                            {category === item.id && (
                                <motion.span
                                    className="faqCategoryIndicator"
                                    layoutId="faq-category-indicator"
                                    transition={pillTransition}
                                />
                            )}
                            <span className="faqCategoryLabel">{item.label}</span>
                        </button>
                    ))}
                </div>
            </motion.div>

            <div className="faqLayout">
                <motion.div
                    className="faqList"
                    initial={listInitial}
                    whileInView={listInView}
                    viewport={listViewport}
                    transition={listTransition}
                >
                    <AnimatePresence mode="popLayout" initial={false}>
                        {visibleQuestions.flatMap((question, index) => [
                            /* Pod „Vše" (bez hledání) nadpis kategorie nad její první
                               otázkou — ať je vidět, kam otázka patří (15. 11. 2026). */
                            ...(category === "vse" &&
                            !query.trim() &&
                            question.category !== "vse" &&
                            (index === 0 || visibleQuestions[index - 1].category !== question.category)
                                ? [
                                      <motion.h3
                                          key={`kategorie-${question.category}-${question.id}`}
                                          className="faqGroupTitle"
                                          layout
                                          initial={questionInitial}
                                          animate={questionAnimate}
                                          exit={questionExit}
                                      >
                                          {chips.find((chip) => chip.id === question.category)?.label ?? question.category}
                                      </motion.h3>,
                                  ]
                                : []),
                            <Question
                                key={question.id}
                                number={String(index + 1).padStart(2, "0")}
                                title={question.title}
                                answer={renderAnswer(question.desc)}
                                /* Otázka z CMS je dokument: `editableDoc` na celé kartě
                                   otevře popup s formulářem (otázka + odpověď + kategorie
                                   + pořadí). Záložní režim z kódu anotuje texty v místě —
                                   pozicí v BLOKU, ne v zobrazeném seznamu, ten je
                                   filtrovaný a `index` by ukazoval na cizí otázku. */
                                editDoc={
                                    question.doc?.docId
                                        ? editableDoc({ id: question.doc.docId }, question.doc.docType)
                                        : undefined
                                }
                                editTitle={
                                    question.doc
                                        ? undefined
                                        : editable(question.cmsDoc, `questions.${question.cmsIndex}.question`)
                                }
                                editDesc={
                                    question.doc
                                        ? undefined
                                        : editable(question.cmsDoc, `questions.${question.cmsIndex}.answer`)
                                }
                                active={active}
                                setActive={setActive}
                                id={question.id}
                                index={index}
                            />,
                        ])}
                    </AnimatePresence>
                    {!visibleQuestions.length && (
                        <motion.p className="faqEmpty" initial={emptyInitial} animate={emptyAnimate}>
                            Na tohle tu odpověď nemáme. Napište mi a poradím vám osobně.
                        </motion.p>
                    )}
                </motion.div>

                <motion.aside
                    className="faqContact"
                    initial={asideInitial}
                    whileInView={asideInView}
                    viewport={asideViewport}
                    transition={asideTransition}
                >
                    <div className="faqContactImage" {...editable(block, "gallery.3", "image")}>
                        <Image
                            src={photo?.url ?? "/assets/placeholder.svg"}
                            alt={photo?.alt?.trim() || "Ilustrační fotka"}
                            fill
                            sizes="32vw"
                        />
                        <span />
                    </div>
                    <div className="faqContactCopy">
                        <span className="faqEyebrow" {...editable(texts, "accent.1")}>
                            {contactEyebrow}
                        </span>
                        <h3 {...editable(texts, "headline")}>{contactTitle}</h3>
                        <p {...editable(texts, "accent.2")}>{contactLede}</p>
                        <div className="faqContactActions">
                            {/* Hook pro sirku pilulky. WebButton pripoji `className` primo na
                                `<button>`, takze FAQ/styles.scss se na nej dostane, aniz by
                                sahal do ContactDialogu nebo do webButtonu.
                                Anotace na obalu — vnitřek tlačítka se při animaci přepisuje. */}
                            <span {...editable(texts, "accent.3")}>
                                <ContactTrigger text={contactCta} className="faqContactButton" />
                            </span>
                            {/* Telefon: vypsaný tvar i cíl odkazu z jednoho řádku bloku —
                                `editableLink` otevře popup s obojím. */}
                            <a
                                href={contactPhoneHref}
                                {...editableLink(texts, { text: "items.0.value", href: "items.0.note" })}
                            >
                                {contactPhone}
                            </a>
                        </div>
                    </div>
                </motion.aside>
            </div>

        </section>
    )
}

type QuestionProps = {
    /** Odpověď už rozdělená do odstavců (`renderAnswer`). */
    answer: ReactNode
    title: string
    /** Atributy překryvu pro znění otázky a odpovědi. Mimo náhled prázdné. */
    editTitle?: Record<string, string | undefined>
    editDesc?: Record<string, string | undefined>
    /** `editableDoc` na celé kartě — popup s formulářem otázky. Mimo náhled prázdné. */
    editDoc?: Record<string, string | undefined>
    id: string
    number: string
    index: number
    active: ActiveState
    setActive: (next: ActiveState) => void
}

function Question({ answer, title, editTitle, editDesc, editDoc, id, number, index, active, setActive }: QuestionProps) {
    const isActive = active === id

    /* The only per-question value is the stagger delay, and it depends solely on the row's
       position — not on which question happens to be open. */
    const questionTransition = useMemo(
        () => ({
            duration: 0.62,
            delay: Math.min(index * 0.05, 0.3),
            ease: easeReveal,
            layout: questionLayoutTransition,
        }),
        [index]
    )

    return (
        <motion.article
            layout
            className={`question ${isActive ? "active" : ""}`}
            {...editDoc}
            initial={questionInitial}
            animate={questionAnimate}
            exit={questionExit}
            transition={questionTransition}
        >
            <button
                type="button"
                className="questionTitle"
                aria-expanded={isActive}
                aria-controls={`answer-${id}`}
                onClick={() => setActive(isActive ? null : id)}
            >
                <span className="questionNumber">{number}</span>
                <span className="questionLabel" {...editTitle}>{title}</span>
                <span className="questionToggle" aria-hidden="true"><i /><i /></span>
            </button>
            <AnimatePresence initial={false}>
                {isActive && (
                    <motion.div
                        id={`answer-${id}`}
                        className="faqAnswer"
                        initial={answerInitial}
                        animate={answerAnimate}
                        exit={answerInitial}
                        transition={answerTransition}
                    >
                        <motion.div
                            className="faqAnswerCopy"
                            initial={answerCopyInitial}
                            animate={answerCopyAnimate}
                            transition={answerCopyTransition}
                            {...editDesc}
                        >
                            {answer}
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>
        </motion.article>
    )
}

const faqEase = [0.76, 0, 0.24, 1] as Easing

const faqRevealItem: Variants = {
    hidden: { opacity: 0, y: 24 },
    show: { opacity: 1, y: 0, transition: { duration: 0.72, ease: faqEase } },
}

/* Hoisted out of render: the FAQ list re-renders on every keystroke in the search field and on
   every category toggle, so each inline literal was re-allocated per question, per keystroke. */
const sectionViewport = { once: true, amount: 0.34 } as const
const sectionVariants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.09 } },
}
const searchInitial = { opacity: 0, y: 18, clipPath: "inset(0 10% 0 10% round 999px)" }
const searchInView = { opacity: 1, y: 0, clipPath: "inset(0 0% 0 0% round 999px)" }
const searchViewport = { once: true, amount: 0.55 } as const
const searchTransition = { duration: 0.72, ease: easeReveal }
const pillTransition = { type: "spring", stiffness: 420, damping: 36, mass: 0.7 } as const
const listInitial = { opacity: 0, y: 24 }
const listInView = { opacity: 1, y: 0 }
const listViewport = { once: true, amount: 0.12 } as const
const listTransition = { duration: 0.7, ease: easeReveal }
const emptyInitial = { opacity: 0 }
const emptyAnimate = { opacity: 1 }
const asideInitial = { opacity: 0, y: 30, clipPath: "inset(0 0 18% 0 round 18px)" }
const asideInView = { opacity: 1, y: 0, clipPath: "inset(0 0 0% 0 round 18px)" }
const asideViewport = { once: true, amount: 0.35 } as const
const asideTransition = { duration: 0.7, ease: easeReveal }

const questionInitial = { opacity: 0, y: 14 }
const questionAnimate = { opacity: 1, y: 0 }
const questionExit = { opacity: 0, y: -10 }
const answerInitial = { height: 0, opacity: 0 }
const answerAnimate = { height: "auto", opacity: 1 }
/*
 * The accordion is the slowest thing on the page on purpose — an answer that unfolds is easier to
 * follow than one that snaps. The panel's own height and the `layout` transition that slides the
 * rows below it share a duration: if they differ, the rows visibly race the panel they are being
 * pushed by. The copy starts a beat into the opening and lands just before it finishes.
 */
const answerTransition = { duration: 1.05, ease: easeReveal }
const answerCopyInitial = { opacity: 0, y: 12 }
const answerCopyAnimate = { opacity: 1, y: 0 }
const answerCopyTransition = { delay: 0.34, duration: 0.62, ease: easeReveal }
const questionLayoutTransition = { duration: 1.05, ease: easeReveal }
