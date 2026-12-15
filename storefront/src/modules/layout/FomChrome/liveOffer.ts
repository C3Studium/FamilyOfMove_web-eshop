import { getActivitiesOffer } from "@lib/data/activities"

import type { Live } from "./activities"

/** Živá nabídka aktivit — jeden dotaz za návštěvu, sdílí ho okno aktivity i průvodci. */
let liveOffer: Promise<Live | null> | null = null
export function loadLive(): Promise<Live | null> {
  liveOffer ??= getActivitiesOffer()
    .then((r) => (r.ok ? (r.data as Live) : null))
    .catch(() => null)
  return liveOffer.then((v) => {
    if (!v) liveOffer = null // chyba sítě: příště zkusit znovu
    return v
  })
}
