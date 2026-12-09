/**
 * Úvodní stránka — SLUŽBY (`#sluzby`).
 *
 * Blok `index.sluzby`:
 * - `title`  → velký nadpis „Služby" (h2)
 * - `body`   → patička bočního sloupce „Pohyb, komunita a rozvoj v praxi."
 *              (řádky = odstavce nebo `<br>`)
 * - `items[]` → služby v pořadí:
 *     `label` = číslo / klíč služby (jen identifikátor),
 *     `value` = název (zalomení řádku nebo `<br>` = nový řádek nadpisu),
 *     `note`  = popis,
 *     `lead`  = odkaz (`#aktivity`, `/store`, `/podpora`, plná URL…)
 * - `gallery[]` → fotky služeb ve stejném pořadí.
 *
 * Prázdné CMS = obsah prototypu (data.ts). Koláž má čtyři pevná místa;
 * položky nad čtyři ukazuje jen seznam na telefonu a tabletu.
 */

import type { CopyBlocks } from "@lib/util/site-copy"
import { galleryUrl, paragraphs } from "@lib/util/site-copy"

import ServicesClient from "./ServicesClient"
import { FALLBACK_FOOT, FALLBACK_SERVICES, FALLBACK_TITLE, type Service } from "./data"

export default function HomeServices({ copy }: { copy: CopyBlocks }) {
  const block = copy["index.sluzby"]
  const items = block?.items ?? []
  const count = Math.max(FALLBACK_SERVICES.length, items.length)

  const services: Service[] = []
  for (let i = 0; i < count; i++) {
    const item = items[i]
    const base = FALLBACK_SERVICES[i]
    // Nový řádek nadpisu: zalomení v poli nebo `<br>`.
    const title = (item?.value?.replace(/<br\s*\/?>/gi, "\n").trim() || base?.title || "")
    if (!title) continue
    services.push({
      key: item?.label?.trim() || base?.key || `sluzba-${i + 1}`,
      title,
      text: item?.note?.trim() || base?.text || "",
      href: item?.lead?.trim() || base?.href || "/podpora",
      photo: galleryUrl(block, i, base?.photo || FALLBACK_SERVICES[i % FALLBACK_SERVICES.length].photo),
      item: item ? i : null,
    })
  }

  const foot = paragraphs(block)

  return (
    <ServicesClient
      block={block ?? null}
      title={block?.title?.trim() || FALLBACK_TITLE}
      foot={foot.length ? foot : FALLBACK_FOOT}
      services={services}
    />
  )
}
