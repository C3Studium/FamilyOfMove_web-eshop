/**
 * Výpis aktualit `/aktuality` — port prototypu 02-aktuality (varianta
 * „Bloky: šedé", výchozí) a jeho telefonního chování (11-telefon-a-tablet/blog).
 *
 * Tmavá stránka: obří AKTUALITY, pod ním bloky článků rozložené po
 * 12 sloupcích (na telefonu pod sebou, střídavě vlevo a vpravo), hřiště
 * a písmo v pozadí, světlo po mřížce a žlutý traceur, který po blocích
 * běhá. Úvodní sekce = 4 nejnovější články, zbytek je archiv zakončený
 * druhým AKTUALITY. Pod tím odběr novinek.
 *
 * Bloky (Studio, stránka `aktuality`):
 *   aktuality.seo         titulek a popis stránky (getPageSeo)
 *   aktuality.uvod        title = velký nadpis h1 („Aktuality")
 *                         items: popisek („Aktuality — akce / blog", roh úvodní sekce),
 *                                archiv („Archiv — 2026 / 2027", roh archivu),
 *                                paticka („Family of Move", spodní roh sekcí)
 *   aktuality.karty       items: cist („Číst článek"), prihlasit („Přihlásit se", akce),
 *                                akce („Akce", štítek akce), cteni („{min} min čtení")
 *   aktuality.vypis       items: filtr („Kategorie"), stitek („Štítek"), zrusit („Zobrazit vše"),
 *                                novejsi („← Novější"), starsi („Starší →"),
 *                                strana („Strana {n} z {pocet}")
 *   aktuality.prazdne     title, body (první odstavec), items: odkaz („Všechny aktuality")
 *   aktuality.newsletter  title („Aktuality e-mailem"), body (podtitulek),
 *                         items: placeholder, tlacitko, odeslano, chyba, souhlas
 *
 * Články samotné nejsou bloky — čtou se z `@lib/data/news` (zatím data v kódu).
 * Filtr a stránkování jsou v adrese (`?kategorie=`, `?stitek=`, `?strana=`),
 * takže fungují na serveru i bez JS.
 */

import type { NewsPost } from "@lib/data/news"
import type { CopyBlocks } from "@lib/util/site-copy"

import { eventStamp, formatTime, splitPlace } from "../shared/format"
import type { CardVM } from "./Card"
import NewsListClient from "./NewsListClient"

export const toCard = (p: NewsPost): CardVM => {
  const ev = p.event
  const place = ev ? splitPlace(ev.place) : null
  return {
    slug: p.slug,
    href: `/aktuality/${p.slug}`,
    title: p.title,
    perex: p.perex,
    category: p.category.label,
    readMinutes: p.readMinutes,
    image: { url: p.cover.url, alt: p.cover.alt },
    event:
      ev && place
        ? { time: formatTime(ev.start), city: place.city, spot: place.spot, place: ev.place, stamp: eventStamp(ev.start) }
        : null,
  }
}

export default function NewsList({
  posts,
  copy,
  filter,
  pager,
}: {
  posts: NewsPost[]
  copy: CopyBlocks
  filter: { kind: "kategorie" | "stitek"; label: string } | null
  pager: { page: number; pages: number; prev: string | null; next: string | null }
}) {
  return (
    <NewsListClient
      cards={posts.map(toCard)}
      blocks={{
        uvod: copy["aktuality.uvod"],
        karty: copy["aktuality.karty"],
        vypis: copy["aktuality.vypis"],
        prazdne: copy["aktuality.prazdne"],
        newsletter: copy["aktuality.newsletter"],
      }}
      filter={filter}
      pager={pager}
    />
  )
}
