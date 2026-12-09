/**
 * Článek `/aktuality/<slug>` — port prototypu 03-blog-clanek, varianta
 * #a Editorial (výchozí; #b Zine se neportuje), telefon a tablet podle
 * 11-telefon-a-tablet/post.
 *
 * Hlavička na střed (štítek kategorie, velký nadpis po řádcích, ručně psaný
 * podtitulek, autor · datum · čtení), natržená úvodní fotka s lístkem, pod
 * ní tři sloupce: obsah článku a sdílení (vlevo, lepí se) · text · lístky
 * (vpravo). Na užší obrazovce zůstane jen text (sdílení se přesune pod
 * štítky). Na konci autor, výzva a „Čti dál". Nahoře proužek, kolik je
 * přečteno.
 *
 * Bloky (Studio, stránka `aktuality`):
 *   aktuality.clanek      items: obsah („V článku"), sdilet („Sdílej"),
 *                                kopirovat („Kopírovat odkaz"), sdilet-nativne („Sdílet"),
 *                                zkopirovano („Odkaz je ve schránce"),
 *                                cteni („Čtení"), minut („{min} min"),
 *                                dalsi („Čti dál"), vse („Všechny články"),
 *                                hotovo („hotovo! zítra znovu 💪"), postup („{n} ze {pocet}")
 *   aktuality.clanek-cta  title („Chceš to zkusit s námi?"), body (první odstavec,
 *                         „První trénink je zdarma.") — výchozí výzva, když ji článek nemá
 *   tlacitko.aktuality.clanek-cta  tlačítko výzvy („Zkušební trénink", výchozí cíl /podpora)
 *
 * Obsah článku (nadpis, text, fotky, autor…) není blok — čte se z
 * `@lib/data/news`.
 */

import type { NewsPost } from "@lib/data/news"
import { tagSlug } from "@lib/data/news"
import type { CopyBlocks } from "@lib/util/site-copy"
import { button, buttonHref, buttonLabel } from "@lib/util/site-copy"

import { formatDate } from "../shared/format"
import { edgeMk, tornNote, tornRect } from "../shared/torn"
import ArticleClient, { type ArticleEdges, type ArticleVM, type RelatedVM } from "./Article"

/** Rozdělí nadpis do nejvýš tří zhruba stejně dlouhých řádků. */
function splitTitle(title: string): string[] {
  const words = title.split(/\s+/).filter(Boolean)
  if (words.length <= 2) return [title]
  const lines = Math.min(3, Math.ceil(title.length / 12))
  const target = title.length / lines
  const out: string[] = []
  let cur = ""
  for (const w of words) {
    if (cur && (cur + " " + w).length > target * 1.15 && out.length < lines - 1) {
      out.push(cur)
      cur = w
    } else cur = cur ? `${cur} ${w}` : w
  }
  if (cur) out.push(cur)
  return out
}

/* Vnitřní odkazy v HTML článku (`/store?k=…`) zůstávají bez země: adresy
   webu jsou bez /cz (obchod jen pro Česko), stejně jako u LocalizedClientLink. */

export default function Article({
  post,
  related,
  copy,
}: {
  post: NewsPost
  related: NewsPost[]
  copy: CopyBlocks
}) {
  const sub = post.subtitle
  const at = sub?.highlight ? sub.text.indexOf(sub.highlight) : -1
  const ctaKey = "aktuality.clanek-cta"

  const vm: ArticleVM = {
    slug: post.slug,
    title: post.title,
    titleLines: post.titleLines?.length ? post.titleLines : splitTitle(post.title),
    subtitle: sub
      ? at >= 0
        ? { before: sub.text.slice(0, at), hl: sub.highlight as string, after: sub.text.slice(at + (sub.highlight as string).length) }
        : { before: sub.text, hl: "", after: "" }
      : null,
    category: { label: post.category.label, href: `/aktuality?kategorie=${post.category.slug}` },
    date: formatDate(post.date),
    dateIso: post.date,
    readMinutes: post.readMinutes,
    author: post.author,
    cover: post.cover,
    body: post.body,
    tags: (post.tags ?? []).map((t) => ({ label: t, href: `/aktuality?stitek=${encodeURIComponent(tagSlug(t))}` })),
    asideNotes: post.asideNotes ?? [],
    cta: post.cta ?? null,
  }

  const rel: RelatedVM[] = related.map((p) => ({
    href: `/aktuality/${p.slug}`,
    title: p.title,
    category: p.category.label,
    image: { url: p.cover.url, alt: p.cover.alt },
  }))

  // Natržené okraje — stejná semínka jako prototyp (`tornRect(31,9)` u fotky,
  // lístky `tornNote(700 + i·7)` v pořadí stránky…).
  const edges: ArticleEdges = {
    cover: tornRect(31, 9),
    chip: tornNote(8, 5, 3),
    hl: tornNote(61, 4, 4),
    ctaT: edgeMk(5),
    ctaR: edgeMk(9, 4),
    authorImg: tornNote(67, 3, 4),
    duo: tornNote(55, 3, 5),
    single: tornNote(54, 3, 5),
    rel: [0, 1, 2].map((i) => tornNote(80 + i, 3, 5)),
    notes: Array.from({ length: 10 }, (_, i) => tornNote(700 + i * 7)),
  }

  return (
    <ArticleClient
      post={vm}
      related={rel}
      edges={edges}
      blocks={{ clanek: copy["aktuality.clanek"], cta: copy[ctaKey] }}
      ctaButton={{
        doc: button(copy, ctaKey),
        label: buttonLabel(copy, ctaKey, "Zkušební trénink"),
        href: buttonHref(copy, ctaKey, "/podpora"),
      }}
    />
  )
}
