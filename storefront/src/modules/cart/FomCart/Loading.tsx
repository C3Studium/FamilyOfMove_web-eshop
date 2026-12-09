import FomSteps from "@modules/checkout/FomSteps"

import s from "./style.module.scss"

/** Načítání košíku — kroky objednávky a tlumené pruhy na místě výpisu. */
export default function FomCartLoading() {
  return (
    <div className={s.page} data-fom-page="kosik" aria-busy="true">
      <FomSteps current="kosik" />
      <div className={s.skeleton} aria-label="Načítám košík">
        <i />
        <i />
        <i />
      </div>
    </div>
  )
}
