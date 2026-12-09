import { Metadata } from "next"

import { listNews, listNewsCategories, tagSlug } from "@lib/data/news"
import { getPageContentFull, getPageSeo } from "@lib/data/site-copy"
import NewsList from "@modules/blog/NewsList"

/*
 * Stránka `aktuality` zatím není v `CopyPage` (src/lib/util/site-copy.ts)
 * ani ve valecms.config — do té doby se čte přetypováním a prázdné CMS
 * znamená texty z kódu. Po registraci stránky stačí přetypování smazat.
 */
const PAGE = "aktuality" as unknown as Parameters<typeof getPageContentFull>[0]

/** Článků na stránku: úvod (4) + archiv (11), jako prototyp. */
const PER_PAGE = 15

export async function generateMetadata(): Promise<Metadata> {
  return getPageSeo(PAGE, {
    title: "Aktuality",
    description: "Novinky Family of Move — tábory, kroužky, akce, závody a články o parkouru.",
  })
}

type SearchParams = Promise<{ kategorie?: string | string[]; stitek?: string | string[]; strana?: string | string[] }>

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined

/**
 * Aktuality — výpis článků (prototyp 02-aktuality).
 *
 * `?kategorie=<slug>` a `?stitek=<slug>` filtrují (odkazy z článku),
 * `?strana=<n>` stránkuje. Texty stránky: bloky `aktuality.*` (viz
 * `modules/blog/NewsList`).
 */
export default async function NewsPage(props: { searchParams: SearchParams }) {
  const sp = await props.searchParams
  const category = one(sp.kategorie)
  const tag = one(sp.stitek)
  const page = Math.max(1, parseInt(one(sp.strana) ?? "1", 10) || 1)

  const [copy, categories, { posts, count }] = await Promise.all([
    getPageContentFull(PAGE),
    listNewsCategories(),
    listNews({ category, tag, limit: PER_PAGE, offset: (page - 1) * PER_PAGE }),
  ])

  let filter: { kind: "kategorie" | "stitek"; label: string } | null = null
  if (category) {
    filter = { kind: "kategorie", label: categories.find((c) => c.slug === category)?.label ?? category }
  } else if (tag) {
    // štítek v původní podobě (s diakritikou) z prvního článku, který ho nese
    filter = { kind: "stitek", label: posts[0]?.tags?.find((t) => tagSlug(t) === tag) ?? tag }
  }

  const pages = Math.max(1, Math.ceil(count / PER_PAGE))
  const href = (n: number) => {
    const q = new URLSearchParams()
    if (category) q.set("kategorie", category)
    if (tag) q.set("stitek", tag)
    if (n > 1) q.set("strana", String(n))
    const s = q.toString()
    return `/aktuality${s ? `?${s}` : ""}`
  }

  return (
    <NewsList
      posts={posts}
      copy={copy}
      filter={filter}
      pager={{
        page,
        pages,
        prev: page > 1 ? href(Math.min(page - 1, pages)) : null,
        next: page < pages ? href(page + 1) : null,
      }}
    />
  )
}
