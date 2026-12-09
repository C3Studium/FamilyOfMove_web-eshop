import FomMark from "./Mark"
import s from "./extras.module.scss"

/** Načítání stránky výrobku — prázdný papír se znakem, žádná kostra staré stránky. */
export default function FomProductLoading() {
  return (
    <main data-fom-page="produkt" className={s.loading} aria-busy="true">
      <FomMark className={s.loadingMark} />
      <span className={s.srOnly} role="status">
        Načítám výrobek…
      </span>
    </main>
  )
}
