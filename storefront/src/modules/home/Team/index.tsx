/**
 * Úvodní stránka — NÁŠ TÝM (`#tym`).
 *
 * Blok `index.tym`:
 * - `title`    → svislý nápis vlevo „NÁŠ TÝM"
 * - `headline` → nadpis nástěnky (h2) „Koho budete vídat"
 * - `body`     → podtitulek „Máme tým od roku 2012"
 * - `items[]`  → členové v pořadí:
 *     `label` = přezdívka (Kecka, Můža…),
 *     `value` = role,
 *     `note`  = krátké bio (okno člena),
 *     `lead`  = lísteček pod fotkou (nepovinné, „nejmladší · skáče nejvýš")
 * - `gallery[]` → fotky členů ve stejném pořadí.
 *
 * Celé jméno, fakta, „staty", sociální sítě, výřez postavy a portrétek drží
 * kód (data.ts) a ke členovi z CMS se přiřadí podle přezdívky. Člen, kterého
 * kód nezná, je v okně bez nich (místo výřezu ukáže fotku).
 *
 * Nástěnka má čtyři místa — ukáže se prvních nejvýš čtyři členové.
 * Prázdné CMS = obsah prototypu.
 */

import type { CopyBlocks } from "@lib/util/site-copy"
import { galleryUrl, paragraphs } from "@lib/util/site-copy"

import TeamClient from "./TeamClient"
import {
  FALLBACK_HEADLINE,
  FALLBACK_SIDE,
  FALLBACK_SMALL,
  FALLBACK_TEAM,
  SLOTS,
  nameKey,
  type Member,
} from "./data"

export default function HomeTeam({ copy }: { copy: CopyBlocks }) {
  const block = copy["index.tym"]
  const items = (block?.items ?? []).filter((item) => item.label?.trim())

  let members: Member[]
  if (items.length) {
    members = items.slice(0, SLOTS.length).map((item, i): Member => {
      const name = item.label.trim()
      const known = FALLBACK_TEAM.find((m) => nameKey(m.name) === nameKey(name))
      const index = block!.items.indexOf(item)
      const fallbackPhoto = known?.img ?? FALLBACK_TEAM[i % FALLBACK_TEAM.length].img
      const photo = galleryUrl(block, index, fallbackPhoto)
      return {
        id: known?.id ?? `clen-${i + 1}`,
        name,
        full: known?.full ?? "",
        role: item.value?.trim() || known?.role || "",
        does: known?.does ?? "",
        note: item.lead?.trim() || known?.note || "",
        bio: item.note?.trim() || known?.bio || "",
        img: photo,
        cut: known?.cut ?? null,
        ar: known?.ar ?? 1,
        face: known?.face ?? null,
        op: known?.op ?? "50% 40%",
        dood: known?.dood ?? null,
        facts: known?.facts ?? [],
        stats: known?.stats ?? [],
        soc: known?.soc ?? [],
        item: index,
      }
    })
  } else {
    members = FALLBACK_TEAM.map((m) => ({ ...m, item: null }))
  }

  const small = paragraphs(block)[0]

  return (
    <TeamClient
      block={block ?? null}
      side={block?.title?.trim() || FALLBACK_SIDE}
      headline={block?.headline?.trim() || FALLBACK_HEADLINE}
      small={small || FALLBACK_SMALL}
      members={members}
    />
  )
}
