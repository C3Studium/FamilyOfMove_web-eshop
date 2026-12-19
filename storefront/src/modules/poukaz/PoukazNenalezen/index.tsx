import { TextSlot } from "@c3studium/valecms/texts"
import ContactEmailLink from "@modules/common/components/contact-email"
import styles from "../panel.module.scss"

/**
 * Špatný nebo neúplný odkaz (chybí token, token nesedí, poukaz neexistuje).
 * Záměrně jedna stránka pro všechny případy — z odpovědi se nedá poznat,
 * jestli poukaz s tímhle id existuje.
 */
export default function PoukazNenalezen() {
  return (
    <main className={styles.page}>
      <section className={styles.panel}>
        <span className={styles.eyebrow} data-tone="warn">
          Dárkový poukaz
        </span>
        <h1>
          Poukaz se nepodařilo
          <em>najít.</em>
        </h1>
        <TextSlot
          ids={[
            "poukaz.poukazdetail_1",
            "poukaz.poukazdetail_2",
            "poukaz.poukazdetail_3",
            "poukaz.poukazdetail_4",
            "poukaz.poukazdetail_5",
            "poukaz.poukazdetail_7",
            "poukaz.poukazdetail_8",
            "poukaz.poukazdetail_9",
            "poukaz.poukazdetail_10",
            "poukaz.poukazdetail_12",
            "poukaz.poukazdetail_14",
            "poukaz.poukazdetail_15",
            "poukaz.poukazdetail_16",
            "poukaz.poukazdetail_17",
            "poukaz.poukazkarta_1",
          ]}
          className={styles.lede}
        />
        <p className={styles.lede}>
          Zkontrolujte prosím odkaz z e-mailu — nejjistější je otevřít ho
          tlačítkem přímo v e-mailu, ať se nic neusekne. Kdyby to pořád
          nešlo, napište mi na{" "}
          <ContactEmailLink role="objednavky" /> a poukaz
          dohledám.
        </p>
      </section>
    </main>
  )
}
