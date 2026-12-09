"use client"

import Image from "next/image"
import type { CSSProperties, MouseEvent, ReactNode } from "react"
import { useEffect, useMemo, useState } from "react"

import type { NewsBlock, NewsImage, NewsPost } from "@lib/data/news"
import { useSiteReducedMotion } from "@lib/context/MotionPreferenceProvider"
import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import type { CopyBlock, CopyButton } from "@lib/util/site-copy"
import { fillPlaceholders, itemText, paragraphs } from "@lib/util/site-copy"
import LocalizedClientLink from "@modules/common/components/localized-client-link"
import { useGate } from "@/motion/LoadProvider"

import { ed, item, title as blockTitle } from "../shared/edit"
import { Checklist, Progress, Share } from "./Interactive"
import { Pictogram } from "./pictograms"
import s from "./style.module.scss"

export type ArticleVM = {
  slug: string
  title: string
  titleLines: string[]
  subtitle: { before: string; hl: string; after: string } | null
  category: { label: string; href: string }
  date: string
  dateIso: string
  readMinutes: number
  author: NewsPost["author"]
  cover: NewsPost["cover"]
  body: NewsBlock[]
  tags: { label: string; href: string }[]
  asideNotes: { label: string; text: string }[]
  cta: NewsPost["cta"] | null
}

export type RelatedVM = { href: string; title: string; category: string; image: { url: string; alt: string } }

export type ArticleEdges = {
  cover: string
  chip: string
  hl: string
  ctaT: string
  ctaR: string
  authorImg: string
  duo: string
  single: string
  rel: string[]
  notes: string[]
}

const ARR = (
  <svg viewBox="0 0 22 12" aria-hidden="true">
    <path d="M0 6h20M15 1l5 5-5 5" />
  </svg>
)

/** Vnitřní cíl → `LocalizedClientLink`, vnější → `<a>`. */
function Go({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  if (href.startsWith("/")) {
    return (
      <LocalizedClientLink href={href} className={className}>
        {children}
      </LocalizedClientLink>
    )
  }
  return (
    <a href={href} className={className}>
      {children}
    </a>
  )
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase()

export default function ArticleClient({
  post,
  related,
  edges,
  blocks,
  ctaButton,
}: {
  post: ArticleVM
  related: RelatedVM[]
  edges: ArticleEdges
  blocks: { clanek?: CopyBlock; cta?: CopyBlock }
  ctaButton: { doc?: CopyButton; label: string; href: string }
}) {
  useEditRerender()
  const reduced = useSiteReducedMotion()
  const { go } = useGate()
  const B = blocks.clanek

  /* ------------------------------------------------------------- texty -- */
  const tocLabel = item(B, "obsah", "V článku")
  const shareLabel = item(B, "sdilet", "Sdílej")
  const readLabel = item(B, "cteni", "Čtení")
  const minutes = fillPlaceholders(itemText(B, "minut", "{min} min"), { min: String(post.readMinutes) })
  const nextLabel = item(B, "dalsi", "Čti dál")
  const allLabel = item(B, "vse", "Všechny články")
  const shareTexts = {
    copy: itemText(B, "kopirovat", "Kopírovat odkaz"),
    share: itemText(B, "sdilet-nativne", "Sdílet"),
    copied: itemText(B, "zkopirovano", "Odkaz je ve schránce"),
    fb: "Sdílet na Facebooku",
    wa: "Poslat přes WhatsApp",
  }
  const doneText = itemText(B, "hotovo", "hotovo! zítra znovu 💪")
  const progressText = itemText(B, "postup", "{n} ze {pocet}")

  // výzva na konci: vlastní z článku, jinak blok `aktuality.clanek-cta`
  const ctaTitle = post.cta?.title ?? blockTitle(blocks.cta, "Chceš to zkusit s námi?").text
  const ctaText = post.cta?.text ?? (paragraphs(blocks.cta)[0]?.trim() || "První trénink je zdarma.")
  const ctaTitleAttrs = post.cta ? {} : ed(blocks.cta, "title")
  const ctaTextAttrs = post.cta || !paragraphs(blocks.cta)[0] ? {} : ed(blocks.cta, "body")
  const ctaLabel = post.cta?.label ?? ctaButton.label
  const ctaHref = post.cta?.href ?? ctaButton.href
  const ctaLabelAttrs = post.cta?.label ? {} : ed(ctaButton.doc, "label")

  /* --------------------------------------------------- obsah článku -- */
  const toc = useMemo(
    () =>
      post.body
        .filter((b): b is Extract<NewsBlock, { type: "heading" }> => b.type === "heading")
        .map((h) => ({ id: `a-${h.id}`, label: h.toc || h.text })),
    [post.body]
  )
  const [active, setActive] = useState<string | null>(null)
  useEffect(() => {
    const els = toc.map((t) => document.getElementById(t.id)).filter(Boolean) as HTMLElement[]
    if (!els.length) return
    // poslední mezititulek, který přejel horních 40 % okna
    const io = new IntersectionObserver(
      () => {
        const line = document.documentElement.clientHeight * 0.4
        let cur: string | null = null
        els.forEach((el) => {
          if (el.getBoundingClientRect().top < line) cur = el.id
        })
        setActive(cur)
      },
      { rootMargin: "0px 0px -60% 0px", threshold: [0, 1] }
    )
    els.forEach((el) => io.observe(el))
    return () => io.disconnect()
  }, [toc])
  const jump = (e: MouseEvent<HTMLAnchorElement>, id: string) => {
    const el = document.getElementById(id)
    if (!el) return
    e.preventDefault()
    el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" })
    history.replaceState(null, "", `#${id}`)
  }

  let noteI = 0
  const nextNote = () => edges.notes[noteI++ % edges.notes.length]
  const coverNoteEdge = post.cover.note ? nextNote() : ""

  const vars = {
    "--chip-edge": edges.chip,
    "--hl-edge": edges.hl,
    "--cta-t": edges.ctaT,
    "--cta-r": edges.ctaR,
  } as CSSProperties

  const share = <Share title={post.title} labels={shareTexts} />

  const figure = (img: NewsImage, cls: string, edge: string | null, sizes: string) => (
    <figure className={`${s.ph} ${cls}`} style={edge ? ({ "--nc": edge } as CSSProperties) : undefined}>
      <div className={s.phImg}>
        <Image src={img.url} alt={img.alt} fill sizes={sizes} />
      </div>
      {img.caption || img.label ? (
        <figcaption>
          {img.label ? <b>{img.label}</b> : null}
          {img.caption}
        </figcaption>
      ) : null}
    </figure>
  )

  const renderBlock = (b: NewsBlock, i: number) => {
    switch (b.type) {
      case "lede":
        return <p key={i} className={s.lede} dangerouslySetInnerHTML={{ __html: b.html }} />
      case "paragraph":
        return <p key={i} dangerouslySetInnerHTML={{ __html: b.html }} />
      case "heading":
        return (
          <h2 key={i} id={`a-${b.id}`}>
            {b.kicker ? <small>{b.kicker}</small> : null}
            {b.text}
          </h2>
        )
      case "quote":
        return (
          <blockquote key={i} className={s.pull}>
            <p>
              {b.text}
              {b.highlight ? (
                <>
                  <br />
                  <span className={s.hl2}>{b.highlight}</span>
                </>
              ) : null}
            </p>
            {b.cite ? <cite>— {b.cite}</cite> : null}
          </blockquote>
        )
      case "steps":
        return (
          <ol key={i} className={s.steps4}>
            {b.items.map((st, j) => (
              <li key={j}>
                {st.pictogram ? <Pictogram kind={st.pictogram} className={s.roll} y={s.rollY} g={s.rollG} /> : null}
                <b>
                  <i>{String(j + 1).padStart(2, "0")}</i>
                  {st.title}
                </b>
                <p>{st.text}</p>
              </li>
            ))}
          </ol>
        )
      case "image":
        if (b.images.length >= 2) {
          return (
            <div key={i} className={`${s.duo} ${b.wide ? s.wide : ""}`}>
              {figure(b.images[0], s.taped, null, "(orientation: portrait) and (max-width: 999px) 92vw, 40vw")}
              {figure(b.images[1], s.torn, edges.duo, "(orientation: portrait) and (max-width: 999px) 92vw, 34vw")}
            </div>
          )
        }
        return (
          <div key={i} className={b.wide ? s.wide : undefined}>
            {figure(b.images[0], s.torn, edges.single, "(orientation: portrait) and (max-width: 999px) 92vw, 60vw")}
          </div>
        )
      case "list":
        return (
          <ul key={i} className={b.style === "mistakes" ? s.mist : s.bullets}>
            {b.items.map((it, j) => (
              <li key={j}>
                <i aria-hidden="true">{b.style === "mistakes" ? "✕" : ""}</i>
                <span>
                  {it.title ? <b>{it.title}</b> : null}
                  <span dangerouslySetInnerHTML={{ __html: it.text }} />
                </span>
              </li>
            ))}
          </ul>
        )
      case "checklist":
        return (
          <Checklist
            key={i}
            storageKey={`fom-blog-${post.slug}`}
            title={b.title}
            items={b.items}
            note={b.note}
            edge={nextNote()}
            labels={{
              done: doneText,
              progress: (n, total) => fillPlaceholders(progressText, { n: String(n), pocet: String(total) }),
            }}
          />
        )
    }
  }

  const body = post.body.map(renderBlock)
  const asideEdges = post.asideNotes.map(() => nextNote())

  const sub = post.subtitle
  const a = post.author

  return (
    <div className={s.page} data-fom-page="aktuality-clanek" style={vars}>
      <Progress />
      <article className={s.wrap} data-in={go ? "1" : "0"}>
        <header className={s.hero}>
          <LocalizedClientLink href={post.category.href} className={s.cat}>
            {post.category.label}
          </LocalizedClientLink>
          <h1>
            {post.titleLines.map((line, i) => (
              <span key={i} className={s.ln}>
                <span style={{ animationDelay: `${(i * 0.07).toFixed(2)}s` }}>{line}</span>
              </span>
            ))}
          </h1>
          {sub ? (
            <p className={s.mkr}>
              {sub.before}
              {sub.hl ? <b className={s.hl2}>{sub.hl}</b> : null}
              {sub.after}
            </p>
          ) : null}
          <div className={s.meta}>
            <div className={s.by}>
              <span className={s.av}>
                {a.avatar ? <Image src={a.avatar} alt="" width={44} height={44} /> : <i>{initials(a.name)}</i>}
              </span>
              <span>
                <b>{a.name}</b>
                {a.role ? <small>{a.role}</small> : null}
              </span>
            </div>
            <span>
              <time dateTime={post.dateIso}>
                <b>{post.date}</b>
              </time>
            </span>
            <span>
              <span {...readLabel.attrs}>{readLabel.text}</span> <b>{minutes}</b>
            </span>
          </div>
        </header>

        <div className={s.cover}>
          <figure className={`${s.ph} ${s.torn}`} style={{ "--nc": edges.cover } as CSSProperties}>
            <div className={s.coverImg}>
              <Image
                src={post.cover.url}
                alt={post.cover.alt}
                fill
                priority
                sizes="(orientation: portrait) and (max-width: 999px) 100vw, min(1320px, 94vw)"
              />
            </div>
          </figure>
          {post.cover.note ? (
            <div className={`${s.note} ${s.tape} ${s.stk}`} style={{ "--nc": coverNoteEdge } as CSSProperties} aria-hidden="true">
              {post.cover.note}
            </div>
          ) : null}
        </div>

        <div className={s.grid}>
          <aside className={s.rail}>
            {toc.length ? (
              <nav aria-labelledby="fom-a-toc">
                <h2 className={s.railH} id="fom-a-toc" {...tocLabel.attrs}>
                  {tocLabel.text}
                </h2>
                <ol>
                  {toc.map((t) => (
                    <li key={t.id}>
                      <a href={`#${t.id}`} onClick={(e) => jump(e, t.id)} aria-current={active === t.id ? "location" : undefined}>
                        {t.label}
                      </a>
                    </li>
                  ))}
                </ol>
              </nav>
            ) : null}
            <p className={s.railH} {...shareLabel.attrs}>
              {shareLabel.text}
            </p>
            <div className={s.railShare}>{share}</div>
          </aside>

          <div className={s.body}>
            {body}

            {post.tags.length ? (
              <div className={s.tags}>
                {post.tags.map((t) => (
                  <LocalizedClientLink key={t.label} href={t.href}>
                    #{t.label}
                  </LocalizedClientLink>
                ))}
              </div>
            ) : null}

            <div className={s.shareInline}>
              <span className={s.railH}>{shareLabel.text}</span>
              {share}
            </div>

            {a.bio ? (
              <div className={s.author}>
                {a.avatar ? (
                  <span className={s.authorImg} style={{ "--nc": edges.authorImg } as CSSProperties}>
                    <Image src={a.avatar} alt="" fill sizes="96px" />
                  </span>
                ) : (
                  <span className={`${s.authorImg} ${s.authorInit}`} style={{ "--nc": edges.authorImg } as CSSProperties} aria-hidden="true">
                    {initials(a.name)}
                  </span>
                )}
                <div>
                  <b>{a.name}</b>
                  {a.role ? <small>{a.role}</small> : null}
                  <p>{a.bio}</p>
                </div>
              </div>
            ) : null}

            <div className={s.ctaBox}>
              <div>
                <b {...ctaTitleAttrs}>{ctaTitle}</b>
                <p {...ctaTextAttrs}>{ctaText}</p>
              </div>
              <Go href={ctaHref} className={s.cta}>
                <span {...ctaLabelAttrs}>{ctaLabel}</span>
                {ARR}
              </Go>
            </div>
          </div>

          <aside className={s.aside}>
            {post.asideNotes.map((n, i) => (
              <div
                key={i}
                className={`${s.note} ${i === 0 ? s.tape : ""}`}
                style={{ "--nc": asideEdges[i] } as CSSProperties}
              >
                <small>{n.label}</small>
                {n.text}
              </div>
            ))}
          </aside>
        </div>

        {related.length ? (
          <section className={s.rel} aria-labelledby="fom-a-rel">
            <div className={s.relH}>
              <h2 id="fom-a-rel" {...nextLabel.attrs}>
                {nextLabel.text}
              </h2>
              <LocalizedClientLink href="/aktuality" className={s.lnk}>
                <span {...allLabel.attrs}>{allLabel.text}</span>
              </LocalizedClientLink>
            </div>
            <div className={s.relG}>
              {related.map((r, i) => (
                <LocalizedClientLink key={r.href} href={r.href} className={s.rc}>
                  <figure className={`${s.ph} ${s.torn}`} style={{ "--nc": edges.rel[i % edges.rel.length] } as CSSProperties}>
                    <div className={s.rcImg}>
                      <Image src={r.image.url} alt="" fill sizes="(orientation: portrait) and (max-width: 999px) 92vw, 30vw" />
                    </div>
                  </figure>
                  <small>{r.category}</small>
                  <b>{r.title}</b>
                </LocalizedClientLink>
              ))}
            </div>
          </section>
        ) : null}
      </article>
    </div>
  )
}
