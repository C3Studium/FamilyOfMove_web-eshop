import { ResultPage } from "./parts"
import s from "./style.module.scss"

/** Načítání stránek výsledku — kroky a lístek „Chvilku…". */
export default function FomResultLoading() {
  return (
    <ResultPage outcome="ok" lastLabel="Hotovo">
      <div className={s.done} aria-busy="true">
        <div className={s.paying} role="status">
          <small>Objednávka</small>
          <span>Chvilku…</span>
          <i className={s.bar} aria-hidden="true">
            <i />
          </i>
        </div>
      </div>
    </ResultPage>
  )
}
