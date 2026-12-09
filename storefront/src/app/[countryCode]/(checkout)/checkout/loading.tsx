import styles from "../styles/loading.module.scss"

/** Načítání pokladny — tichá kostra v rozvržení FoM (kroky, formulář, souhrn). */
export default function Loading() {
  return (
    <div className={styles.root} data-fom-page="pokladna" aria-busy="true" aria-label="Načítáme pokladnu">
      <div className={styles.steps} />
      <div className={styles.grid}>
        <div className={styles.col}>
          <div className={styles.head} />
          <div className={styles.line} />
          <div className={styles.box} />
          <div className={styles.box} />
        </div>
        <div className={styles.side}>
          <div className={styles.head} />
          <div className={styles.box} />
          <div className={styles.go} />
        </div>
      </div>
    </div>
  )
}
