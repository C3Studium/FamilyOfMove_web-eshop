"use client"

import ActivityDialog from "./ActivityDialog"
import { useChrome } from "./context"
import { usePresence } from "./hooks"
import KrouzkyStepper from "./KrouzkyStepper"

import a from "./activity.module.scss"

/**
 * Okno aktivity pro odkazy `data-activity` kdekoli na webu (karty, hero,
 * štítky v hlavičce, patička, hledání). Rychlý vstup má vlastní instanci
 * s „← Aktivity"; tady je jen ✕, Escape a klik mimo okno zavřou.
 */
export default function ActivityLayer() {
  const { open, activity, hide } = useChrome()
  const isOpen = open === "activity"
  /* Kroužky mají vlastní velké okno s průvodcem přihlášky (12. 12. 2026). */
  const steps = isOpen && activity === "krouzky"
  const { mounted, on } = usePresence(isOpen && !steps, 700)

  return (
    <>
      <KrouzkyStepper active={steps} onClose={() => hide()} />
      <div className={a.layer} hidden={!mounted} data-on={on || undefined}>
      <div className={a.scrim} onClick={() => hide({ focus: false })} aria-hidden="true" />
      <ActivityDialog id="fom-activity" which={isOpen && !steps ? activity : null} onClose={() => hide()} />
      </div>
    </>
  )
}
