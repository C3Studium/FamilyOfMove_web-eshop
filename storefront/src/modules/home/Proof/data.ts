import type { ClubReview } from "@lib/data/club-reviews"
import type { CopyBlock } from "@lib/util/site-copy"

/**
 * Obsah sekce „Čísla, zmínky a recenze" — výchozí data z prototypu a jejich
 * sestavení z bloků Studia. Čisté funkce, bez Reactu: volá je serverový
 * `index.tsx` a klient dostane hotová pole.
 */

/* ------------------------------------------------------------- 01 čísla -- */

export type ProofStat = {
  /** Číslo, jak se píše na zdi („5000"). */
  n: string
  /** Jednotka u čísla („let") — může chybět. */
  unit: string
  /** Popisek pod číslem („pohybu od založení"). */
  label: string
  /** Číselná hodnota (výška zdi). */
  v: number
  /** Žlutá zeď. */
  y: boolean
  /** Cesty pro `editable()` — jen u čísel ze Studia. */
  paths: { n?: string; unit?: string; label?: string }
}

/** Prototyp, `STATS` v bloku `proof`. */
const FALLBACK_STATS: Omit<ProofStat, "paths">[] = [
  { v: 12, n: "12", unit: "let", label: "pohybu od založení", y: false },
  { v: 8, n: "8", unit: "", label: "letních táborů", y: false },
  { v: 5000, n: "5000", unit: "", label: "kroužků", y: true },
  { v: 30, n: "30", unit: "", label: "vystoupení", y: false },
  { v: 8, n: "8", unit: "", label: "příměstských táborů", y: false },
  { v: 8, n: "8", unit: "", label: "workshopů", y: false },
]

const YES = /^(y|yes|ano|1|true|žlutá|zluta|yellow)$/i

/** Položky `index.cisla`, které nejsou čísla (lístky, drobné texty). */
const RESERVED = /^(note\.\d+|small|bigword)$/

export function buildStats(block: CopyBlock | undefined): ProofStat[] {
  const items = (block?.items ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.label.trim() && !RESERVED.test(item.label.trim()))

  if (!items.length) return FALLBACK_STATS.map((stat) => ({ ...stat, paths: {} }))

  const stats = items.map(({ item, index }) => {
    const n = item.label.trim()
    const v = Number(n.replace(/[^\d.,]/g, "").replace(",", ".")) || 0
    return {
      n,
      unit: item.note.trim(),
      label: item.value.trim(),
      v,
      y: YES.test(item.lead.trim()),
      paths: {
        n: `items.${index}.label`,
        unit: `items.${index}.note`,
        label: `items.${index}.value`,
      },
    }
  })

  // Žádná zeď označená ve Studiu → žlutá je ta s největším číslem (jako v prototypu).
  if (!stats.some((stat) => stat.y)) {
    const max = stats.reduce((best, stat, i) => (stat.v > stats[best].v ? i : best), 0)
    stats[max].y = true
  }
  return stats
}

/* ------------------------------------------------------- 02 psali o nás -- */

export type ProofClip = {
  /** Malý řádek nad hlavičkou novin („Písecký", „Týdeník"). */
  kicker: string
  /** Jméno novin („deník.cz"). */
  masthead: string
  /** Titulek článku. */
  headline: string
  /** Rubrika a datum — jen u ukázek z prototypu (položka Studia je nemá). */
  dateline: [string, string] | null
  /** Kam karta vede: článek v aktualitách, stránka webu, nebo cizí web. */
  href: string
  /** Cizí web — otevře se v nové kartě. Článek a stránka webu ve stejné. */
  external: boolean
  /** Logo novin (`gallery[i]`); bez něj se jméno novin vysází jako logo. */
  logo: string | null
  logoAlt: string
  /** Ukázka z prototypu, ne skutečný článek. */
  demo: boolean
  paths: { kicker?: string; masthead?: string; headline?: string }
}

/**
 * Pole `lead` položky → adresa karty.
 *
 * - `https://…` (nebo `//…`) = článek na webu novin, otevře se v nové kartě,
 * - `/cesta` = stránka tohoto webu,
 * - cokoli jiného = slug článku v aktualitách (`zimni-jam-v-hale-pisek` →
 *   `/aktuality/zimni-jam-v-hale-pisek`).
 */
export function clipLink(lead: string): { href: string; external: boolean } {
  const v = lead.trim()
  if (!v) return { href: "", external: false }
  if (/^(https?:)?\/\//i.test(v)) return { href: v, external: true }
  if (v.startsWith("/")) return { href: v, external: false }
  const slug = v.replace(/^aktuality\//, "").replace(/^\/+|\/+$/g, "")
  return { href: `/aktuality/${slug}`, external: false }
}

/* Ukázky vedou na články z aktualit, ať jde proklik vyzkoušet hned. */
const FALLBACK_CLIPS: Omit<ProofClip, "logo" | "logoAlt" | "paths" | "external">[] = [
  {
    kicker: "Písecký",
    masthead: "deník.cz",
    headline: "Sem přijde titulek článku z Píseckého deníku",
    dateline: ["Region", "datum"],
    href: "/aktuality/krouzky-od-zari-nove-misto-v-pisku",
    demo: true,
  },
  {
    kicker: "svobodný prostor pro vaše názory",
    masthead: "Písecký svět",
    headline: "Titulek článku z Píseckého světa",
    dateline: ["Sport", "datum"],
    href: "/aktuality/zimni-jam-v-hale-pisek",
    demo: true,
  },
  {
    kicker: "Týdeník",
    masthead: "Písecké postřehy",
    headline: "Titulek článku z Píseckých postřehů",
    dateline: ["Volný čas", "datum"],
    href: "/aktuality/letni-tabory-2027-spoustime-prihlasky",
    demo: true,
  },
]

export function buildClips(block: CopyBlock | undefined): ProofClip[] {
  const image = (i: number) => ({
    logo: block?.gallery?.[i]?.url || null,
    logoAlt: block?.gallery?.[i]?.alt || "",
  })
  const items = (block?.items ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.value.trim() || item.note.trim())

  if (!items.length) return FALLBACK_CLIPS.map((clip, i) => ({ ...clip, external: false, ...image(i), paths: {} }))

  return items.map(({ item, index }, i) => ({
    kicker: item.label.trim(),
    masthead: item.value.trim(),
    headline: item.note.trim(),
    dateline: null,
    ...clipLink(item.lead),
    demo: false,
    ...image(i),
    paths: {
      kicker: `items.${index}.label`,
      masthead: `items.${index}.value`,
      headline: `items.${index}.note`,
    },
  }))
}

/* ------------------------------------------------ 02b naši sponzoři -- */

export type ProofSponsor = {
  /** Logo; `null` = prázdné místo ukázky (sponzoři ještě nejsou ve Studiu). */
  src: string | null
  name: string
  /** Web sponzora (nová karta), nebo prázdné. */
  href: string
}

/** Kolik prázdných míst ukáže sekce, dokud ve Studiu nejsou loga. */
const SPONSOR_PLACEHOLDERS = 10

/**
 * Loga sponzorů z bloku `index.sponzori`: `gallery[i]` = logo,
 * `items[i]` (nepovinné) = `value` jméno (alt loga), `lead` web sponzora.
 * Bez log vrátí prázdná místa — sekce je pak označená jako ukázka.
 */
export function buildSponsors(block: CopyBlock | undefined): { sponsors: ProofSponsor[]; demo: boolean } {
  const logos = (block?.gallery ?? []).filter((g) => g?.url)
  if (!logos.length) {
    return {
      demo: true,
      sponsors: Array.from({ length: SPONSOR_PLACEHOLDERS }, () => ({ src: null, name: "", href: "" })),
    }
  }
  return {
    demo: false,
    sponsors: logos.map((g, i) => {
      const item = block?.items?.[i]
      const link = clipLink(item?.lead ?? "")
      return {
        src: g.url,
        name: item?.value.trim() || g.alt || "",
        href: link.external ? link.href : "",
      }
    }),
  }
}

/* ------------------------------------------------------------ 03 recenze -- */

export type ProofReview = {
  key: string
  /** Id dokumentu `review` (jen náhled Studia) — pro `editableDoc`. */
  docId: string | null
  /** Nadpis karty: začátek a zvýrazněný konec. */
  head: string
  mark: string
  /** Úryvek na kartě (zkrácený CSS) a celý text v okně. */
  excerpt: string
  full: string
  name: string
  /** Fotka autora (kulatá u jména); `null` = kroužek s iniciálami. */
  avatar: string | null
  /** Razítko dole: velký řádek a malý pod ním. */
  stampBig: string
  stampSmall: string
  /** Řádek „kdo · odkud · kdy" v okně. */
  who: string
  facebook: boolean
  demo: boolean
}

const DEMO_EXCERPT =
  "Tady bude celý text recenze z Facebooku — sem se dá prvních pár vět, zbytek otevře „Celá recenze“."
const DEMO_FULL = "Tady bude celý text recenze z Facebooku."

/** Prototyp, `REV` v bloku `proof`. */
const FALLBACK_REVIEWS: { head: string; mark: string; name: string; town: string; y: string; full?: string }[] = [
  {
    head: "Ovlivnilo to celou naši rodinu.",
    mark: "Prostě boží!",
    name: "Tereza Kramerova",
    town: "Oslov",
    y: "2018",
    full: "Když Theo přijel z tohoto campu, padaly z něj informace, že nesnáší „konga do préca“ a podobné záležitosti, kterým jsem pramálo rozuměla. Dospěl tam. Překonal mnohokrát sám sebe. Pořídil si celou sadu modřin… ale to, co zažil a naučil se, to patří do cenné sbírky klučičích prožitků. Jsem nadšená, že jsme Family Of Move objevili. Díky Rehana za to, že jsi nám o nich řekla, a Theo s Lukym mohli udělat tak prima parcourovou dvojku. Ovlivnilo to vlastně celou naši rodinu, protože když jdem na procházku, tak všichni, včetně čtyřleté Marion, přeskakujem překážky, seskakujem, lezeme.. a Theo nám k tomu dává odborné názvy. Prostě boží!",
  },
  { head: "Syn se těší", mark: "na každý trénink.", name: "Jméno Příjmení", town: "Písek", y: "2024" },
  {
    head: "Trenéři mají s dětmi",
    mark: "neskutečnou trpělivost.",
    name: "Jméno Příjmení",
    town: "Praha",
    y: "2025",
  },
  { head: "Nejlepší tábor,", mark: "na kterém dcera byla.", name: "Jméno Příjmení", town: "Tábor", y: "2023" },
  {
    head: "Z ostýchavého kluka je",
    mark: "sebevědomý traceur.",
    name: "Jméno Příjmení",
    town: "Strakonice",
    y: "2024",
  },
]

/**
 * Nadpis karty z textu recenze: první věta (nanejvýš ~70 znaků), poslední dvě
 * slova zvýrazněná — stejný rytmus jako ručně psané nadpisy v prototypu.
 */
function headline(message: string): { head: string; mark: string } {
  const first = message.split(/(?<=[.!?…])\s+/)[0] ?? message
  let title = first
  if (title.length > 72) {
    const cut = title.slice(0, 70)
    title = cut.slice(0, cut.lastIndexOf(" ") > 30 ? cut.lastIndexOf(" ") : 70).replace(/[,;:–—-]\s*$/, "") + "…"
  }
  const words = title.split(/\s+/)
  if (words.length < 4) return { head: "", mark: title }
  return { head: words.slice(0, -2).join(" "), mark: words.slice(-2).join(" ") }
}

/** Fotka autora, pokud ji zdroj recenzí nese (`ClubReview` ji zatím nemá — pole je nepovinné). */
function avatarOf(review: ClubReview): string | null {
  const v = (review as ClubReview & { avatar?: unknown }).avatar
  return typeof v === "string" && v.trim() ? v.trim() : null
}

export function buildReviews(reviews: ClubReview[]): ProofReview[] {
  if (reviews.length) {
    return reviews.map((review, i) => {
      const { head, mark } = headline(review.message)
      const tag = review.hashtag.replace(/^#/, "")
      return {
        key: review.id ?? `r${i}`,
        docId: review.id,
        head,
        mark,
        excerpt: review.message,
        full: review.message,
        name: review.name || "Family of Move",
        avatar: avatarOf(review),
        stampBig: tag ? `#${tag}` : "FoM",
        stampSmall: review.about || "Family of Move",
        who: [review.name, review.about].filter(Boolean).join(" · "),
        facebook: false,
        demo: false,
      }
    })
  }

  return FALLBACK_REVIEWS.map((review, i) => ({
    key: `demo${i}`,
    docId: null,
    head: review.head,
    mark: review.mark,
    excerpt: review.full || DEMO_EXCERPT,
    full: review.full || DEMO_FULL,
    name: review.name,
    avatar: null,
    stampBig: review.y,
    stampSmall: `${review.town} · Facebook`,
    who: `${review.name} · ${review.town} · ${review.y}`,
    facebook: true,
    demo: !review.full,
  }))
}
