import styles from "./loading.module.scss"

/*
 * Kostra e-shopu FoM (prototyp 04-eshop): tmavá plocha hera s nadpisem,
 * pod ní nadpis výpisu, lišta a mřížka karet se stejným pravidlem sloupců
 * jako `modules/store/FomStore` (filtry vlevo od tabletu na šířku).
 */
export default function StoreLoading() {
  return (
    <div data-fom-page="eshop" className={styles.root} aria-label="Načítám e-shop" aria-busy="true">
      <div className={styles.hero}>
        <div className={styles.film}>
          <i className={styles.kick} />
          <i className={styles.ghost} />
          <i className={styles.ghostB} />
        </div>
      </div>

      <div className={styles.shop}>
        <div className={styles.head}>
          <i className={styles.title} />
          <i className={styles.lead} />
        </div>
        <div className={styles.layout}>
          <aside className={styles.rail}>
            {Array.from({ length: 7 }, (_, index) => (
              <i key={index} />
            ))}
          </aside>
          <div>
            <i className={styles.bar} />
            <div className={styles.grid}>
              {Array.from({ length: 6 }, (_, index) => (
                <div key={index} className={styles.card}>
                  <i className={styles.image} />
                  <i className={styles.kicker} />
                  <i className={styles.cardTitle} />
                  <i className={styles.price} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
