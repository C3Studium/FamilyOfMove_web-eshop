/**
 * Náš tým — výchozí obsah, rozložení nástěnky a natržené tvary
 * (prototyp `01-hlavni-stranka`, blok `tym`).
 *
 * Všechno tady je čistá funkce semínka: server i klient spočítají totéž,
 * takže ořezy jedou rovnou v HTML.
 */

export type Doodle = "crown" | "loop" | "arrows"

export type Member = {
  id: string
  /** Přezdívka — velké jméno na nástěnce i v okně. */
  name: string
  /** Celé jméno (jen z kódu). */
  full: string
  role: string
  /** Co v týmu dělá — jedna věta, rozbalí se na lístku při najetí. */
  does: string
  /** Lísteček pod fotkou („nejmladší · skáče nejvýš"). */
  note: string
  bio: string
  /** Fotka na nástěnce. */
  img: string
  /** Výřez postavy (PNG s průhledností) do okna; bez něj okno ukáže fotku. */
  cut: string | null
  /** Poměr stran výřezu (šířka / výška). */
  ar: number
  face: string | null
  /** object-position fotky. */
  op: string
  dood: Doodle | null
  facts: [string, string][]
  stats: [string, number][]
  soc: [string, string][]
  /** Index položky v bloku `index.tym`, nebo null (výchozí obsah). */
  item: number | null
}

const T = "/fom/home/tym/"

export const FALLBACK_TEAM: Omit<Member, "item">[] = [
  {
    id: "kecka",
    name: "Kecka",
    full: "Radek Keclík",
    role: "Grafika & sítě",
    does: "Kreslí všechno, co Family of Move nosí a sdílí — od triček po příspěvky.",
    note: "nejmladší · skáče nejvýš",
    face: `${T}face_kecka.jpg`,
    img: `${T}p1.jpg`,
    cut: `${T}p1_cut.png`,
    op: "50% 45%",
    ar: 1.08,
    dood: "crown",
    facts: [
      ["V týmu", "nejmladší"],
      ["Stará se o", "grafiku a sítě"],
      ["Parkour od", "základky"],
    ],
    stats: [
      ["Výška", 10],
      ["Flow", 8],
      ["Technika", 7],
      ["Parta", 9],
    ],
    bio: "Kecka je nejmladší člen týmu, ale zato skáče ze všech nejvýš. Parkouru se věnuje od základní školy. Přivedli ho k němu spolužáci, ale hlavně film Okrsek 13, kde hraje zakladatel parkour David Belle. Kecka se stará o veškerou grafiku, vizuální stránku Family of move a o sociální sítě.",
    soc: [
      ["Facebook", "https://www.facebook.com/radek.keclik"],
      ["Instagram", "https://www.instagram.com/kecka_pk/"],
      ["YouTube", "https://www.youtube.com/user/KeckaPK"],
    ],
  },
  {
    id: "muza",
    name: "Můža",
    full: "Martin Mužík",
    role: "Předseda spolku",
    does: "Drží spolek pohromadě: papíry, žádosti a rozpočet. Na zdi čistá technika.",
    note: "předseda · čistý parkour",
    face: `${T}face_muza.jpg`,
    img: `${T}p4.jpg`,
    cut: `${T}p4_cut.png`,
    op: "50% 60%",
    ar: 0.937,
    dood: "loop",
    facts: [
      ["V týmu", "předseda"],
      ["Stará se o", "spolek a papíry"],
      ["Styl", "čistý, technický"],
    ],
    stats: [
      ["Výška", 7],
      ["Flow", 8],
      ["Technika", 10],
      ["Parta", 9],
    ],
    bio: "Můža se s parkourem setkal poprvé také na základní škole. Má rád „čistý“, technický parkour bez zbytečných salt a pohybů navíc. Stará se o všechny administrativní věci spolku a je zároveň předseda, bez něj by bylo Family of move pořád jen parta kamarádů s nerealizovanou vizí.",
    soc: [],
  },
  {
    id: "vita",
    name: "Víťa",
    full: "Vít Krejčí",
    role: "Technika & foto",
    does: "Staví a hlídá překážky, fotí tréninky a akce.",
    note: "nejstarší · skáče nejdéle",
    face: `${T}face_vita.jpg`,
    img: `${T}p3.jpg`,
    cut: `${T}p3_cut.png`,
    op: "50% 40%",
    ar: 0.812,
    dood: "arrows",
    facts: [
      ["V týmu", "nejstarší"],
      ["Stará se o", "překážky a foto"],
      ["Začínal", "na zahradě"],
    ],
    stats: [
      ["Výška", 8],
      ["Flow", 9],
      ["Technika", 8],
      ["Parta", 10],
    ],
    bio: "Víťa je nejstarší člen týmu. Parkouru se věnuje nejdéle ze všech, ale klouby mu ještě slouží jako za mlada. Parkouru se začal věnovat s kamarády za domem na zahradě, aniž by vůbec věděl, že vlastně dělá parkour. Postupně se dal dohromady s ostatními skákači. Víťa se stará o všechny technické věci, překážky a zároveň jako fotograf zachycuje důležité momenty a zážitky.",
    soc: [
      ["Facebook", "https://www.facebook.com/vitas.krejci"],
      ["Instagram", "https://www.instagram.com/vitkrejci/"],
    ],
  },
  {
    id: "raff",
    name: "Raff",
    full: "Ondřej Raffel",
    role: "Texty & sítě",
    does: "Píše texty, pomáhá se sítěmi a svolává porady.",
    note: "od basketu k parkouru",
    face: `${T}face_raff.jpg`,
    img: `${T}p2.jpg`,
    cut: `${T}p2_cut.png`,
    op: "50% 45%",
    ar: 1.266,
    dood: "crown",
    facts: [
      ["V týmu", "svolává porady"],
      ["Stará se o", "texty"],
      ["Parkour od", "základky"],
    ],
    stats: [
      ["Výška", 7],
      ["Flow", 9],
      ["Technika", 8],
      ["Parta", 10],
    ],
    bio: "Raff se věnuje parkouru od základní školy. Utekl k němu od hraní basketbalu, protože neměl nikdy rád soutěžní sporty. Na konci základní školy mu kamarád ukázal video Davida Bella na YouTube a rovnou šli všechny skoky vyzkoušet na vlastní kůži. Raff se v týmu stará o všemožné texty, Keckovi pomáhá se sociálními sítěmi a občas ostatní nutí, aby se sešli na poradě.",
    soc: [
      ["Facebook", "https://www.facebook.com/ondra.raffel"],
      ["Instagram", "https://www.instagram.com/ondraffom/"],
    ],
  },
]

/** Rozměry souborů v /public (next/image). Výřezy mají stejný rozměr jako fotky. */
export const IMAGE_SIZE: Record<string, { w: number; h: number }> = {
  [`${T}p1.jpg`]: { w: 1000, h: 926 },
  [`${T}p2.jpg`]: { w: 1000, h: 790 },
  [`${T}p3.jpg`]: { w: 1000, h: 1232 },
  [`${T}p4.jpg`]: { w: 1000, h: 1067 },
  [`${T}p1_cut.png`]: { w: 1000, h: 926 },
  [`${T}p2_cut.png`]: { w: 1000, h: 790 },
  [`${T}p3_cut.png`]: { w: 1000, h: 1232 },
  [`${T}p4_cut.png`]: { w: 1000, h: 1067 },
}

export const FALLBACK_SIDE = "Náš tým"
export const FALLBACK_HEADLINE = "Koho budete vídat"
export const FALLBACK_SMALL = "Máme tým od roku 2012"

/* ------------------------------------------------------- natržené tvary -- */

function rng(seed: number) {
  let s = seed
  return () => (s = (s * 16807) % 2147483647) / 2147483647
}

/** Natržený obdélník v procentech (prototyp `torn`). */
export function torn(seed: number, amp = 1.4, n = 14, inset = 0): string {
  const r = rng(seed * 997 + 11)
  const p: [number, number][] = []
  const j = () => (r() - 0.5) * 2 * amp
  const e = (v: number) => Math.max(0, Math.min(100, v))
  for (let i = 0; i < n; i++) p.push([(i / n) * 100, inset + Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([100 - inset - Math.abs(j()), (i / n) * 100])
  for (let i = 0; i < n; i++) p.push([100 - (i / n) * 100, 100 - inset - Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([inset + Math.abs(j()), 100 - (i / n) * 100])
  return "polygon(" + p.map(([x, y]) => e(x).toFixed(2) + "% " + e(y).toFixed(2) + "%").join(",") + ")"
}

/* ------------------------------------------------------------- nástěnka -- */

export type Slot = {
  x: number
  y: number
  w: number
  h: number
  z: number
  r: number
  /** Lísteček: x, y, natočení. */
  n: [number, number, number]
  /** Pásky: x, y (procenta fotky), natočení. */
  tp: [number, number, number][]
}

/** Místa z drátěného modelu (plocha 1109×730). */
export const SLOTS: Slot[] = [
  { x: 15, y: 12.3, w: 44.7, h: 42, z: 2, r: -1, n: [6.5, 17, -4], tp: [[50, 0, -3]] },
  { x: 62.5, y: 3, w: 37.3, h: 59.2, z: 1, r: 1.4, n: [76, 39, 3], tp: [[20, 1, -30], [82, 1, 24]] },
  { x: 0, y: 45.7, w: 37.4, h: 54, z: 3, r: -1, n: [23.6, 86.6, -3], tp: [[50, 0, 4]] },
  { x: 41.9, y: 44.3, w: 46.5, h: 54.5, z: 4, r: 0.8, n: [48.1, 86.6, 2], tp: [[14, 2, -34], [88, 3, 30]] },
]

/** Člen týmu (pořadí) → místo na nástěnce. */
export const MAP = [3, 2, 1, 0]

export const CROSSES: [number, number][] = [
  [8, 30],
  [22, 96],
  [48, 7],
  [99, 58],
  [62, 99],
  [3, 70],
  [99, 16],
]

/** Slova, která se v pozadí občas „přepíšou". */
export const WORDS = ["flow", "kong", "lazy", "precision", "no limits", "od 2012 →", "padat se učí", "crew", "tic tac", "fom"]

/** Názvy triků u míčku. */
export const TRICKS = ["precision", "kong", "lazy", "dash vault", "tic tac", "cat leap", "speed", "monkey"]

/** Hloubka vrstev 3D okna (px). */
export const Z = { face: 130, frame: -110, bg: -90, name: -40, shd: -10, cut: 55, dood: 95, tag: 120, tape: 20 }

/** Výřez postavy usazený dole v rámu poměru 0,8. */
export function cutBox(ar: number) {
  const c = ar > 1 ? 112 : 100
  const hh = ((c / 100) * 0.8) / ar * 100
  return { cx: `${(100 - c) / 2}%`, cy: `${100 - hh + 2}%`, cw: `${c}%` }
}

/** Normalizovaný klíč jména pro spárování položky z CMS s daty v kódu. */
export const nameKey = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim()
