"use client"

import ActivityDialog from "./ActivityDialog"
import { useChrome } from "./context"
import { usePresence } from "./hooks"
import KrouzkyStepper from "./KrouzkyStepper"
import TaboryStepper from "./TaboryStepper"
import WorkshopyStepper from "./WorkshopyStepper"

import a from "./activity.module.scss"

/**
 * Okno aktivity pro odkazy `data-activity` kdekoli na webu (karty, hero,
 * štítky v hlavičce, patička, hledání). Rychlý vstup má vlastní instanci
 * s „← Aktivity"; tady je jen ✕, Escape a klik mimo okno zavřou.
 *
 * Kroužky, Tábory a Workshopy mají vlastní velké okno s průvodcem přihlášky (Stepper.tsx).
 */
export default function ActivityLayer() {
  const { open, activity, hide } = useChrome()
  const isOpen = open === "activity"
  const krouzky = isOpen && activity === "krouzky"
  const tabory = isOpen && activity === "tabory"
  const workshopy = isOpen && activity === "akce"
  const steps = krouzky || tabory || workshopy
  const { mounted, on } = usePresence(isOpen && !steps, 700)

  return (
    <>
      <KrouzkyStepper active={krouzky} onClose={() => hide()} />
      <TaboryStepper active={tabory} onClose={() => hide()} />
      <WorkshopyStepper active={workshopy} onClose={() => hide()} />
      <div className={a.layer} hidden={!mounted} data-on={on || undefined}>
        <div className={a.scrim} onClick={() => hide({ focus: false })} aria-hidden="true" />
        <ActivityDialog id="fom-activity" which={isOpen && !steps ? activity : null} onClose={() => hide()} />
      </div>
    </>
  )
}
