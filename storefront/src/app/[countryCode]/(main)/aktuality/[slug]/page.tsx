import { Metadata } from "next"
import { notFound } from "next/navigation"

import { getNews, relatedNews } from "@lib/data/news"
import { getPageContentFull } from "@lib/data/site-copy"
import Article from "@modules/blog/Article"

/*
 * Texty kolem článku jsou bloky stránky `aktuality` (viz modules/blog/Article).
 * `aktuality` zatím není v `CopyPage` ani ve valecms.config — do té doby
 * přetypování; po registraci ho stačí smazat.
 *
 * Bez `generateStaticParams`: země se berou z regionů Medusy (jako u
 * výrobků), takže to není triviální — článek se vykreslí na požádání.
 */
const PAGE = "aktuality" as unknown as Parameters<typeof getPageContentFull>[0]

const BRAND = "Family of Move"

type Props = {
  params: Promise<{ countryCode: string; slug: string }>
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { slug } = await props.params
  const post = await getNews(slug)
  // nenalezený článek řeší stránka (`notFound()`)
  if (!post) return {}

  return {
    title: post.title,
    description: post.perex,
    // adresy webu jsou bez /cz (obchod jen pro Česko)
    alternates: { canonical: `/aktuality/${post.slug}` },
    openGraph: {
      type: "article",
      title: `${post.title} | ${BRAND}`,
      description: post.perex,
      publishedTime: post.date,
      authors: [post.author.name],
      images: [{ url: post.cover.url, alt: post.cover.alt }],
    },
  }
}

/** Článek aktualit (prototyp 03-blog-clanek, varianta Editorial). */
export default async function NewsArticlePage(props: Props) {
  const { slug } = await props.params
  const post = await getNews(slug)
  if (!post) notFound()

  const [related, copy] = await Promise.all([relatedNews(post.slug, 3), getPageContentFull(PAGE)])

  return <Article post={post} related={related} copy={copy} />
}
