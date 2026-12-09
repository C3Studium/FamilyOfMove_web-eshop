"use client"

import ActivityDialog from "./ActivityDialog"
import { useChrome } from "./context"
import { usePresence } from "./hooks"

import a from "./activity.module.scss"

/**
 * Okno aktivity pro odkazy `data-activity` kdekoli na webu (karty, hero,
 * štítky v hlavičce, patička, hledání). Rychlý vstup má vlastní instanci
 * s „← Aktivity"; tady je jen ✕, Escape a klik mimo okno zavřou.
 */
export default function ActivityLayer() {
  const { open, activity, hide } = useChrome()
  const isOpen = open === "activity"
  const { mounted, on } = usePresence(isOpen, 700)

  return (
    <div className={a.layer} hidden={!mounted} data-on={on || undefined}>
      <div className={a.scrim} onClick={() => hide({ focus: false })} aria-hidden="true" />
      <ActivityDialog id="fom-activity" which={isOpen ? activity : null} onClose={() => hide()} />
    </div>
  )
}
