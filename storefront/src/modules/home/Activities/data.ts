/**
 * Aktivity — data a tvary karet (prototyp 01-hlavni-stranka, blok `aktivity`).
 *
 * Bez "use client": čte to klientská sekce, ale nic tu nesahá na prohlížeč.
 * Tvary (natržené okraje) jsou deterministické — stejné semínko dá na serveru
 * i v prohlížeči tentýž polygon, takže hydratace sedí.
 */

import type { CopyBlock } from "@lib/util/site-copy"
import { activityKeyOf, type ActivityKey } from "@modules/layout/FomChrome/activities"

export type SpecKind = "age" | "when" | "where"

export type Activity = {
  no: string
  title: string
  /** Přání ručním písmem („Chci pravidelně trénovat"); prázdné = řádek se nevykreslí. */
  need: string
  desc: string
  specs: { kind: SpecKind; text: string }[]
  price: string
  /** Text tlačítka po najetí (výchozí „Více"). */
  cta: string
  href: string
  /** Klíč okna aktivity (karta ho otevře místo přechodu), `null` = neznámá aktivita. */
  activity: ActivityKey | null
  img: string
  alt: string
  /** object-position fotky. */
  op: string
  /** Svislý posun karty v řadě (desktop). */
  oy: string
  flip: boolean
  /** Cesty pro `editable()` — jen když text přišel z bloku. */
  edit: { title?: string; desc?: string; image?: string }
}

/** Výchozí odkaz karet — aktivity zatím nemají vlastní stránky. */
export const DEFAULT_HREF = "/podpora"

type Fallback = Omit<Activity, "no" | "edit" | "specs" | "oy" | "activity"> & {
  key: string
  aliases: string[]
  spec: Record<SpecKind, string>
}

/** Prototyp 1:1 (ITEMS v bloku `aktivity`). */
export const FALLBACK: Fallback[] = [
  {
    key: "krouzky",
    aliases: ["krouzky", "krouzek"],
    need: "Chci pravidelně trénovat",
    title: "Kroužky",
    desc: "Pravidelné tréninky s trenérem po celý rok.",
    img: "/fom/home/aktivity/krouzky.jpg",
    alt: "Děti na parkourovém kroužku",
    op: "50% 30%",
    flip: false,
    spec: { age: "6–18 let", when: "Út + Čt odpoledne", where: "Písek · hala" },
    price: "od 1 900 Kč / pololetí",
    cta: "Přihlásit se",
    href: DEFAULT_HREF,
  },
  {
    key: "kempy",
    aliases: ["kempy", "kemp", "tabory", "tabor"],
    need: "Chci něco na léto",
    title: "Kempy",
    desc: "Týden pohybu, přírody a nové party.",
    img: "/fom/home/aktivity/kempy.jpg",
    alt: "Letní parkourový kemp",
    op: "50% 40%",
    flip: false,
    spec: { age: "8–17 let", when: "červenec–srpen", where: "Písek · Šumava" },
    price: "od 3 900 Kč / turnus",
    cta: "Vybrat termín",
    href: DEFAULT_HREF,
  },
  {
    key: "treninky",
    aliases: ["treninky", "trenink"],
    need: "Chci si to jen zkusit",
    title: "Tréninky",
    desc: "Přijď si to zkusit, bez přihlášky.",
    img: "/fom/home/aktivity/treninky.jpg",
    alt: "Otevřený parkourový trénink venku",
    op: "50% 30%",
    flip: true,
    spec: { age: "15+", when: "Ne 16:00", where: "Písek · venku" },
    price: "1. trénink zdarma",
    cta: "Kdy je další",
    href: DEFAULT_HREF,
  },
  {
    key: "komunita",
    aliases: ["komunita", "jamy", "jam"],
    need: "Chci partu",
    title: "Komunita",
    desc: "Jamy a výlety s parkourovou partou.",
    img: "/fom/home/aktivity/komunita.jpg",
    alt: "Parkourová parta na jamu",
    op: "55% 50%",
    flip: false,
    spec: { age: "všechny věky", when: "jam 1× měsíčně", where: "celá ČR" },
    price: "zdarma",
    cta: "Přidat se",
    href: DEFAULT_HREF,
  },
  {
    key: "akce",
    aliases: ["akce", "workshopy", "workshop", "vystoupeni"],
    need: "Chci parkour na akci",
    title: "Akce",
    desc: "Workshop nebo vystoupení pro školu i firmu.",
    img: "/fom/home/aktivity/akce.jpg",
    alt: "Parkourové vystoupení na akci",
    op: "50% 40%",
    flip: false,
    spec: { age: "školy · firmy", when: "celý rok", where: "přijedeme k vám" },
    price: "na poptávku",
    cta: "Poptat akci",
    href: DEFAULT_HREF,
  },
]

/** Svislé posuny karet z prototypu (vh → svh). */
const OY = ["1.8svh", "1.1svh", ".4svh", "-.3svh", "-1svh"]
const SPEC_ORDER: SpecKind[] = ["age", "when", "where"]

const normalize = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z]/g, "")

const findFallback = (title: string) => {
  const key = normalize(title)
  return FALLBACK.find((item) => item.aliases.includes(key))
}

/**
 * Řádek údajů z `note` položky: „věk | kdy | kde | cena".
 *
 * Svislítko (nebo nový řádek) dělí údaje; „·" uvnitř údaje zůstává (Písek · hala).
 * Poslední údaj je cena, když jsou čtyři a víc, nebo když zní jako cena
 * (Kč, zdarma, poptávka). Ostatní jsou řádky s ikonou věk / kdy / kde.
 */
export const parseMeta = (note: string): { specs: Activity["specs"]; price: string } => {
  const parts = note
    .split(/\s*[|\n]\s*/)
    .map((part) => part.trim())
    .filter(Boolean)

  let price = ""
  if (parts.length >= 4) {
    price = parts.slice(3).join(" · ")
    parts.length = 3
  } else if (parts.length >= 2 && /kč|zdarma|popt/i.test(parts[parts.length - 1])) {
    price = parts.pop() as string
  }

  return {
    specs: parts.slice(0, 3).map((text, index) => ({ kind: SPEC_ORDER[index], text })),
    price,
  }
}

const pad = (n: number) => (n < 9 ? `0${n + 1}` : String(n + 1))

/**
 * Karty: položky bloku `index.aktivity-karty`, jinak prototyp.
 *
 * Položka: label = název, value = krátký popis, note = údaje („věk | kdy | kde | cena"),
 * lead = odkaz. Fotky = galerie bloku v pořadí karet. Přání ručním písmem a text
 * tlačítka po najetí patří k aktivitě podle názvu (kroužky, kempy/tábory, tréninky,
 * komunita, akce); nová aktivita je má prázdné / „Více".
 */
export function resolveActivities(block: CopyBlock | undefined): Activity[] {
  const items = (block?.items || []).filter((item) => item.label?.trim())

  if (!items.length) {
    return FALLBACK.map((item, index) => ({
      no: pad(index),
      title: item.title,
      need: item.need,
      desc: item.desc,
      specs: SPEC_ORDER.map((kind) => ({ kind, text: item.spec[kind] })),
      price: item.price,
      cta: item.cta,
      href: item.href,
      activity: activityKeyOf(item.key),
      img: block?.gallery?.[index]?.url || item.img,
      alt: block?.gallery?.[index]?.alt?.trim() || item.alt,
      op: item.op,
      oy: OY[index],
      flip: block?.gallery?.[index]?.url ? false : item.flip,
      edit: block ? { image: `gallery.${index}` } : {},
    }))
  }

  return items.map((item) => {
    const index = (block?.items || []).indexOf(item)
    const position = items.indexOf(item)
    const title = item.label.trim()
    const base = findFallback(title)
    const meta = item.note?.trim()
      ? parseMeta(item.note)
      : base
        ? { specs: SPEC_ORDER.map((kind) => ({ kind, text: base.spec[kind] })), price: base.price }
        : { specs: [], price: "" }
    const photo = block?.gallery?.[position]
    const img = photo?.url || base?.img || FALLBACK[position % FALLBACK.length].img

    return {
      no: pad(position),
      title,
      need: base?.need || "",
      desc: item.value?.trim() || base?.desc || "",
      specs: meta.specs,
      price: meta.price,
      cta: base?.cta || "Více",
      href: item.lead?.trim() || base?.href || DEFAULT_HREF,
      activity: activityKeyOf(base?.key ?? title),
      img,
      alt: photo?.alt?.trim() || base?.alt || title,
      op: photo?.url ? "50% 40%" : base?.op || "50% 40%",
      oy: OY[position % OY.length],
      flip: !photo?.url && Boolean(base?.flip),
      edit: {
        title: `items.${index}.label`,
        desc: item.value?.trim() ? `items.${index}.value` : undefined,
        image: `gallery.${position}`,
      },
    }
  })
}

/* ------------------------------------------------------------- tvary -- */

function rng(seed: number) {
  let s = seed
  return () => (s = (s * 16807) % 2147483647) / 2147483647
}

const clamp100 = (v: number) => Math.max(0, Math.min(100, v))
const polygon = (points: number[][]) =>
  "polygon(" + points.map(([x, y]) => `${clamp100(x).toFixed(2)}% ${clamp100(y).toFixed(2)}%`).join(",") + ")"

/** Natržený okraj (prototyp `torn`). */
export function torn(seed: number, amp = 1.4, n = 14): string {
  const r = rng(seed * 997 + 11)
  const j = () => (r() - 0.5) * 2 * amp
  const p: number[][] = []
  for (let i = 0; i < n; i++) p.push([(i / n) * 100, Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([100 - Math.abs(j()), (i / n) * 100])
  for (let i = 0; i < n; i++) p.push([100 - (i / n) * 100, 100 - Math.abs(j())])
  for (let i = 0; i < n; i++) p.push([Math.abs(j()), 100 - (i / n) * 100])
  return polygon(p)
}

/** Lehce pokřivený obdélník fotky (prototyp `cardShape`). */
export function cardShape(seed: number): string {
  const r = rng(seed * 7919 + 3)
  const J = (a: number) => (r() - 0.5) * 2 * a
  const pts = [
    [0, 4],
    [100, 0],
    [100, 96],
    [0, 100],
  ]
  const seg = [8, 14, 8, 14]
  const P: number[][] = []
  pts.forEach((p, k) => {
    const q = pts[(k + 1) % 4]
    for (let s = 0; s < seg[k]; s++) {
      const t = s / seg[k]
      P.push([p[0] + (q[0] - p[0]) * t + (s ? J(0.5) : 0), p[1] + (q[1] - p[1]) * t + (s ? J(0.4) : 0)])
    }
  })
  return polygon(P)
}

/** Natržený okraj celé plochy a lístku „nový? začni tady". */
export const EDGE = torn(77, 0.9, 30)
export const NOTE_EDGE = torn(55, 3, 5)
const NOTE_ROT = [-3, 2.5, -2, 3, -2.5]

/** Inline proměnné jedné karty. */
export const cardVars = (index: number) => ({
  "--d": `${(0.08 + index * 0.07).toFixed(2)}s`,
  "--cs": cardShape(index + 3),
  "--ns": torn(index + 60, 2.6, 8),
  "--nr": `${NOTE_ROT[index % NOTE_ROT.length]}deg`,
})

/** Česky: 1 možnost, 2–4 možnosti, 5+ možností. */
export const moznosti = (n: number) =>
  n === 1 ? "1 možnost" : n >= 2 && n <= 4 ? `${n} možnosti` : `${n} možností`
