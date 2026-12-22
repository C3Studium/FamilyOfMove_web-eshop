/**
 * Okno aktivity (ActivityDialog): popis, fakta a rozvrh všech pěti aktivit.
 *
 * Otevírá ho každý odkaz s `data-activity="<klíč>"` kdekoli na webu (karty
 * aktivit, dlaždice heroa, štítky v hlavičce, patička, hledání) a rychlý vstup.
 * Klíč z volného textu (název karty ze Studia, štítek) dá `activityKeyOf`.
 *
 * Záloha v kódu, dokud rozvrh nepřijde ze Studia. Volná místa jsou orientační —
 * přihláška jde přes kontaktní formulář (`/podpora?aktivita=…&termin=…#napis-nam`),
 * místo potvrzuje trenér. Bez "use client".
 */

export type ActivityKey = "krouzky" | "tabory" | "treninky" | "komunita" | "akce"

export const ACTIVITY_KEYS: ActivityKey[] = ["krouzky", "tabory", "treninky", "komunita", "akce"]

/** Den v týdnu: 0 = pondělí … 6 = neděle. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6

export const WEEKDAYS = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"] as const

export type Group = {
  id: string
  name: string
  age: string
  days: Weekday[]
  time: string
  place: string
  price: string
  /** Volná místa; 0 = plno (jen náhradník), `null` = bez omezení. */
  free: number | null
}

export type Term = {
  id: string
  name: string
  /** Zkratka do kalendáře („T2", „Jam"). */
  short: string
  /** ISO datum začátku a konce (včetně). */
  from: string
  to: string
  kind: string
  age: string
  place: string
  price: string
  free: number | null
}

export type Offer = {
  id: string
  name: string
  who: string
  length: string
  price: string
}

/** Rozvrh: týdenní skupiny, dny v kalendáři, nebo nabídka na poptávku (bez kalendáře). */
export type Plan =
  | { kind: "weekly"; title: string; groups: Group[] }
  | { kind: "dated"; title: string; terms: Term[]; months: [year: number, month: number, label: string][] }
  | { kind: "offer"; title: string; offers: Offer[] }

export type ActivityInfo = {
  key: ActivityKey
  no: string
  title: string
  kicker: string
  lead: string
  desc: string
  img: string
  /** Volitelné video do úvodu průvodce (mp4/webm, bez zvuku); fotka je plakát. */
  video?: string
  alt: string
  op: string
  facts: [label: string, value: string][]
  cta: string
  perk: string
  plan: Plan
  /** Připíchnutá poznámka přes fotku v úvodu průvodce: [štítek, text]. */
  note?: [label: string, text: string]
  /** „Co si dítě odnese" v úvodu: [název, popis]. */
  gains?: [title: string, text: string][]
  /** „Jak začít" — kroky pod úvodem. */
  start?: string[]
}

const GROUPS: Group[] = [
  { id: "mini", name: "Mini parkour", age: "6–9 let", days: [1], time: "16:00–17:00", place: "Písek · ZŠ J. K. Tyla", price: "1 900 Kč", free: 4 },
  { id: "junior", name: "Junior", age: "10–14 let", days: [0, 3], time: "17:00–18:30", place: "Písek · Parkour hala", price: "2 400 Kč", free: 2 },
  { id: "teens", name: "Teens", age: "14–18 let", days: [2], time: "18:00–19:30", place: "Písek · Parkour hala", price: "2 400 Kč", free: 0 },
  { id: "letna", name: "Letná", age: "8–12 let", days: [1, 3], time: "16:30–18:00", place: "Praha · Letná", price: "2 600 Kč", free: 6 },
  { id: "holesovice", name: "Holešovice", age: "12–18 let", days: [4], time: "17:00–18:30", place: "Praha · Holešovice", price: "2 200 Kč", free: 3 },
  { id: "open", name: "Open trénink", age: "15+ let", days: [6], time: "10:00–12:00", place: "Písek · Parkour hala", price: "150 Kč / trénink", free: 10 },
]

const TERMS: Term[] = [
  { id: "t1", name: "Turnus 1", short: "T1", from: "2027-07-05", to: "2027-07-09", kind: "příměstský", age: "8–12 let", place: "Písek", price: "3 900 Kč", free: 8 },
  { id: "t2", name: "Turnus 2", short: "T2", from: "2027-07-12", to: "2027-07-18", kind: "pobytový", age: "10–17 let", place: "Šumava", price: "6 900 Kč", free: 5 },
  { id: "t3", name: "Turnus 3", short: "T3", from: "2027-07-26", to: "2027-07-30", kind: "příměstský", age: "8–12 let", place: "Písek", price: "3 900 Kč", free: 12 },
  { id: "t4", name: "Turnus 4", short: "T4", from: "2027-08-02", to: "2027-08-08", kind: "pobytový", age: "12–17 let", place: "Šumava", price: "6 900 Kč", free: 0 },
  { id: "t5", name: "Turnus 5", short: "T5", from: "2027-08-16", to: "2027-08-20", kind: "příměstský", age: "8–14 let", place: "Praha", price: "4 200 Kč", free: 15 },
]

const OPEN: Group[] = [
  { id: "ne-venku", name: "Venku", age: "15+ let", days: [6], time: "16:00–18:00", place: "Písek · Palackého sady", price: "150 Kč", free: null },
  { id: "st-praha", name: "Hala Praha", age: "15+ let", days: [2], time: "19:00–20:30", place: "Praha · Holešovice", price: "180 Kč", free: 6 },
  { id: "ct-zeny", name: "Ženský trénink", age: "15+ let", days: [3], time: "18:00–19:30", place: "Písek · Parkour hala", price: "150 Kč", free: 4 },
]

const JAMS: Term[] = [
  { id: "j1", name: "Zimní jam", short: "Jam", from: "2026-12-12", to: "2026-12-12", kind: "jam", age: "všechny věky", place: "Písek · Parkour hala", price: "zdarma", free: null },
  { id: "j2", name: "Vánoční jam", short: "Jam", from: "2026-12-28", to: "2026-12-28", kind: "jam", age: "všechny věky", place: "Praha · Holešovice", price: "zdarma", free: null },
  { id: "j3", name: "Jam na jihu", short: "Jam", from: "2027-01-16", to: "2027-01-16", kind: "jam", age: "všechny věky", place: "České Budějovice", price: "zdarma", free: null },
  { id: "j4", name: "Spotový výlet", short: "Výlet", from: "2027-01-30", to: "2027-01-31", kind: "výlet", age: "12+ let", place: "Brno", price: "jen cesta", free: 9 },
]

const OFFERS: Offer[] = [
  { id: "workshop", name: "Workshop pro třídu", who: "školy · 20–30 dětí", length: "90 min", price: "od 4 500 Kč" },
  { id: "show", name: "Vystoupení", who: "festivaly · firmy", length: "10–20 min", price: "od 9 000 Kč" },
  { id: "team", name: "Teambuilding", who: "firmy · do 40 lidí", length: "2–3 h", price: "od 12 000 Kč" },
  { id: "den", name: "Sportovní den", who: "celá škola", length: "celý den", price: "na poptávku" },
]

export const ACTIVITY: Record<ActivityKey, ActivityInfo> = {
  krouzky: {
    key: "krouzky",
    no: "01",
    title: "Kroužky",
    kicker: "celý školní rok",
    lead: "Pravidelné tréninky s trenérem, jednou nebo dvakrát týdně.",
    desc: "Začínáme pády a dopady, pak přidáváme skoky, přeskoky a lezení. Skupiny dělíme podle věku a zkušeností, takže nikdo nečeká a nikdo se nebojí. Na konci pololetí jde každý domů s vlastní linkou.",
    img: "/fom/home/aktivity/krouzky.jpg",
    alt: "Děti na parkourovém kroužku",
    op: "50% 30%",
    facts: [
      ["Věk", "6–18 let"],
      ["Kdy", "Po–Pá + Ne"],
      ["Kde", "Písek · Praha"],
      ["Cena", "od 1 900 Kč / pololetí"],
    ],
    cta: "Přihlásit se",
    perk: "První trénink zdarma",
    plan: { kind: "weekly", title: "Skupiny", groups: GROUPS },
    note: ["Fakt", "Padat se učí taky"],
    gains: [
      ["Odvaha", "umí spadnout, zvednout se a zkusit to znovu"],
      ["Koordinace", "tělo poslouchá — ve škole, na kole i na hřišti"],
      ["Parta", "skupina kamarádů, na kterou se těší každý týden"],
    ],
    start: ["Přijď na první trénink zdarma", "Vyber plán, dny a čas — zabere to pár minut", "Trénuj každý týden, změny vyřešíš v účtu"],
  },
  tabory: {
    key: "tabory",
    no: "02",
    title: "Tábory",
    kicker: "léto 2027",
    lead: "Týden pohybu, přírody a nové party.",
    desc: "Pobytový parkour camp ve Štědroníně a příměstský tábor v Písku. Každý den parkour s certifikovanými trenéry, k tomu hry a nová parta. Na pobytovém táboře bydlíme v chatkách, jíme 5× denně a o děti se stará hlavní vedoucí a zdravotník.",
    img: "/fom/home/aktivity/kempy.jpg",
    alt: "Letní parkourový tábor",
    op: "50% 40%",
    facts: [
      ["Věk", "8–17 let"],
      ["Kdy", "červenec–srpen"],
      ["Kde", "Písek · Praha · Šumava"],
      ["Cena", "od 3 900 Kč / turnus"],
    ],
    cta: "Vybrat termín",
    perk: "Záloha 1 000 Kč drží místo",
    plan: {
      kind: "dated",
      title: "Turnusy",
      terms: TERMS,
      months: [
        [2027, 7, "Červenec 2027"],
        [2027, 8, "Srpen 2027"],
      ],
    },
  },
  treninky: {
    key: "treninky",
    no: "03",
    title: "Tréninky",
    kicker: "každý týden · bez přihlášky",
    lead: "Přijď si to zkusit. Stačí boty a pití.",
    desc: "Otevřené tréninky pro každého od 15 let. Nemusíš nic umět ani se předem hlásit: trenér rozdělí skupinu podle úrovně a ukáže, kde začít. První trénink je zdarma, další platíš na místě.",
    img: "/fom/home/aktivity/treninky.jpg",
    alt: "Otevřený parkourový trénink venku",
    op: "50% 30%",
    facts: [
      ["Věk", "15+ let"],
      ["Kdy", "St · Čt · Ne"],
      ["Kde", "Písek · Praha"],
      ["Cena", "150 Kč / trénink"],
    ],
    cta: "Chci přijít",
    perk: "První trénink zdarma",
    plan: { kind: "weekly", title: "Kdy trénujeme", groups: OPEN },
  },
  komunita: {
    key: "komunita",
    no: "04",
    title: "Komunita",
    kicker: "jamy · výlety · parta",
    lead: "Jamy a výlety s parkourovou partou.",
    desc: "Jednou za měsíc se potkáváme na jamu: volný trénink pro všechny, kdo skáčou, bez ohledu na klub a úroveň. Mezi jamy jezdíme na výlety po spotech v Česku. Vstup je zdarma, stačí přijít.",
    img: "/fom/home/aktivity/komunita.jpg",
    alt: "Parkourová parta na jamu",
    op: "55% 50%",
    facts: [
      ["Věk", "všechny věky"],
      ["Kdy", "jam 1× měsíčně"],
      ["Kde", "celá ČR"],
      ["Cena", "zdarma"],
    ],
    cta: "Přidat se",
    perk: "Bez přihlášky, bez poplatku",
    plan: {
      kind: "dated",
      title: "Nejbližší jamy",
      terms: JAMS,
      months: [
        [2026, 12, "Prosinec 2026"],
        [2027, 1, "Leden 2027"],
      ],
    },
  },
  akce: {
    key: "akce",
    no: "05",
    title: "Workshopy",
    kicker: "pro veřejnost · školy · firmy",
    lead: "Naše workshopy i program na míru pro školu, firmu nebo festival.",
    desc: "Přivezeme trenéry, žíněnky i překážky a za hodinu naučíme třídu bezpečně padat a skákat. Na festival nebo firemní den připravíme vystoupení na míru. Termín a cenu domluvíme podle místa a počtu lidí.",
    img: "/fom/home/aktivity/akce.jpg",
    alt: "Parkourové vystoupení na akci",
    op: "50% 40%",
    facts: [
      ["Pro", "školy · firmy"],
      ["Kdy", "celý rok"],
      ["Kde", "přijedeme k vám"],
      ["Cena", "na poptávku"],
    ],
    cta: "Vybrat workshop",
    perk: "Odpovíme do dvou pracovních dnů",
    plan: { kind: "offer", title: "Co přivezeme", offers: OFFERS },
  },
}

const ALIASES: Record<string, ActivityKey> = {
  krouzky: "krouzky",
  krouzek: "krouzky",
  parkour: "krouzky",
  tabory: "tabory",
  tabor: "tabory",
  kempy: "tabory",
  kemp: "tabory",
  treninky: "treninky",
  trenink: "treninky",
  komunita: "komunita",
  jamy: "komunita",
  jam: "komunita",
  akce: "akce",
  workshopy: "akce",
  workshop: "akce",
  vystoupeni: "akce",
}

/** „Tábory 2027" → `tabory`, „Kempy" → `tabory`; neznámé → `null`. */
export function activityKeyOf(text: string | null | undefined): ActivityKey | null {
  if (!text) return null
  const word = text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .find(Boolean)
  return (word && ALIASES[word]) || null
}

/** `#aktivita-tabory` (i `/cz#aktivita-tabory`) → `tabory`; jiná kotva → `null`. */
export function activityFromHash(href: string): ActivityKey | null {
  const match = /#aktivita-([a-z]+)$/.exec(href)
  const key = match?.[1] as ActivityKey | undefined
  return key && ACTIVITY_KEYS.includes(key) ? key : null
}

/** Odkaz na přihlášku: téma a předmět formuláře předvyplní `prefillFrom`. */
export const signUpHref = (key: ActivityKey, termin?: string) =>
  `/podpora?aktivita=${key}${termin ? `&termin=${encodeURIComponent(termin)}` : ""}#napis-nam`

const pad = (n: number) => String(n).padStart(2, "0")

/** „5.–9. 7." / „30. 7.–3. 8." / „12. 12." */
export function termRange(term: Term) {
  const [, fm, fd] = term.from.split("-").map(Number)
  const [, tm, td] = term.to.split("-").map(Number)
  if (term.from === term.to) return `${fd}. ${fm}.`
  return fm === tm ? `${fd}.–${td}. ${tm}.` : `${fd}. ${fm}.–${td}. ${tm}.`
}

export const groupWhen = (group: Group) =>
  `${group.days.map((d) => WEEKDAYS[d]).join(" + ")} ${group.time}`

/** Měsíc jako mřížka týdnů od pondělí (`null` = prázdné pole). */
export function monthGrid(year: number, month: number) {
  const first = new Date(Date.UTC(year, month - 1, 1))
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const lead = (first.getUTCDay() + 6) % 7
  const cells: (string | null)[] = Array.from({ length: lead }, () => null)
  for (let d = 1; d <= days; d++) cells.push(`${year}-${pad(month)}-${pad(d)}`)
  while (cells.length % 7) cells.push(null)
  return cells
}

export const termOn = (terms: Term[], iso: string) =>
  terms.find((term) => iso >= term.from && iso <= term.to)

/* ── živá nabídka (backend `/store/activities/offer`) ─────────────────── */

export type LiveTerm = Term & { state?: string; price_amount?: number; deposit?: number | null }

/** Živá nabídka z backendu (kroužky + tábory + tréninky + komunita). */
export type Live = {
  krouzky?: { groups: Group[] }
  tabory?: { terms: LiveTerm[]; months: [number, number, string][] }
  treninky?: { groups: Group[] }
  komunita?: { terms: Term[]; months: [number, number, string][] }
}

const uniq = (xs: string[]) => xs.filter((x, i) => x && xs.indexOf(x) === i)

/** Fakta a výhoda okna podle živé nabídky (místo ukázkových textů). */
export function liveFacts(key: ActivityKey, live: Live | null): { facts?: [string, string][]; perk?: string; free?: number } {
  if (key === "krouzky" && live?.krouzky?.groups.length) {
    const g = live.krouzky.groups
    const ages = uniq(g.map((x) => x.age))
    return {
      free: g.reduce((a, x) => a + (typeof x.free === "number" && x.free > 0 ? x.free : 0), 0),
      facts: [
        ["Věk", ages.length ? ages.join(" · ") : "děti a mládež"],
        ["Kdy", uniq(g.flatMap((x) => (x.days as number[]).map((d) => WEEKDAYS[d]))).join(" · ")],
        ["Kde", uniq(g.map((x) => x.place.split(" · ")[0])).join(" · ")],
        // první skupina nemusí mít cenu vyplněnou; bez ceny řádek vynechat
        ["Cena", g.find((x) => x.price)?.price ?? ""],
      ].filter(([, value]) => value) as [string, string][],
    }
  }
  if (key === "tabory" && live?.tabory?.terms.length) {
    const t = live.tabory.terms
    const min = Math.min(...t.map((x) => x.price_amount ?? Infinity))
    const dep = t.find((x) => x.deposit)?.deposit
    return {
      facts: [
        ["Věk", uniq(t.map((x) => x.age)).join(" · ") || "děti"],
        ["Kdy", live.tabory.months.map((m) => m[2]).join(" · ")],
        ["Kde", uniq(t.map((x) => x.place)).join(" · ")],
        ["Cena", Number.isFinite(min) ? `od ${min.toLocaleString("cs-CZ")} Kč` : t[0].price],
      ],
      perk: t.some((x) => x.state === "prereg")
        ? "Předregistrace — zatím nic neplatíte"
        : dep
          ? `Záloha ${dep.toLocaleString("cs-CZ")} Kč drží místo`
          : "Platí se až po potvrzení přihlášky",
    }
  }
  return {}
}
