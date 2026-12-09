import "server-only"

import { draftMode } from "next/headers"
import { documentId, readerFor, stringValue } from "@c3studium/valecms/server/site"

/**
 * Recenze KLUBU (Family of Move) ze Studia — typ `review` s frontou ke
 * schválení (valecms.config.ts: `reviews: true`). Na webu jen schválené,
 * v pořadí `order`. Recenze výrobků jsou jinde (Medusa).
 *
 * Nikdy nevyhodí: prázdné nebo nedostupné CMS = prázdné pole a sekce
 * spadne na ukázkové recenze v kódu.
 */
export type ClubReview = {
  /** Id dokumentu — jen v náhledu Studia (pro `editableDoc`), jinak null. */
  id: string | null
  /** Kdo píše („Petra, máma Theo"). */
  name: string
  /** O kom / o čem recenze je (kroužek, tábor, trenér) — může být prázdné. */
  about: string
  message: string
  /** Volný štítek, např. `tabory`, `krouzky`. */
  hashtag: string
}

type DocReader = (options: {
  type: string
  sort?: { field: string; direction: "asc" | "desc" }
  perPage?: number
}) => Promise<Record<string, unknown>[]>

export const getClubReviews = async (limit = 12): Promise<ClubReview[]> => {
  // `draftMode()` mimo try/catch — v Next je to dynamické API, ne chyba.
  const preview = (await draftMode()).isEnabled
  try {
    const read = readerFor({ draft: preview }) as DocReader
    const rows = await read({
      type: "review",
      sort: { field: "data.order", direction: "asc" },
      perPage: Math.max(limit * 2, 24),
    })
    return rows
      .filter((data) => data.approved === true)
      .map((data) => ({
        id: preview ? documentId(data) : null,
        name: stringValue(data.customerName).trim(),
        about: stringValue(data.consultantName).trim(),
        message: stringValue(data.message).trim(),
        hashtag: stringValue(data.hashtag).trim(),
      }))
      .filter((review) => review.message)
      .slice(0, limit)
  } catch (error) {
    console.error("[cms] Recenze klubu se nepodařilo načíst.", error)
    return []
  }
}
