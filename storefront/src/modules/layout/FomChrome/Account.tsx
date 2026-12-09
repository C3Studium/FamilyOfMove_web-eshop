"use client"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"

import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { NAV } from "./copy"

import m from "./menu.module.scss"

/**
 * Lístky účtu (prototyp `#chAcc`). Nepřihlášený: přihlášení a registrace
 * (obojí na `/account`, přepínač je na stránce). Přihlášený: „Můj účet"
 * se jménem, objednávky a profil.
 */
export default function Account() {
  useEditRerender()
  const { data, open } = useChrome()
  const nav = data.blocks.nav
  const t = (label: keyof typeof NAV) => itemText(nav, label, NAV[label] as string)
  const customer = data.customer

  return (
    <div id="fom-acc" className={m.acc} role="dialog" aria-label={t("ucet")} hidden={open !== "acc"}>
      {customer ? (
        <>
          <ChromeLink to="/account" className={`${m.note} ${m.y}`}>
            <b {...editableItem(nav, "ucet.muj")}>{t("ucet.muj")}</b>
            {customer.name ? <em> {customer.name}</em> : null}
          </ChromeLink>
          <ChromeLink to="/account/orders" className={m.note} {...editableItem(nav, "ucet.objednavky")}>
            {t("ucet.objednavky")}
          </ChromeLink>
          <ChromeLink to="/account/nastaveni" className={m.note} {...editableItem(nav, "ucet.profil")}>
            {t("ucet.profil")}
          </ChromeLink>
        </>
      ) : (
        <>
          <ChromeLink to="/account" className={`${m.note} ${m.y}`}>
            <b {...editableItem(nav, "ucet.prihlasit")}>{t("ucet.prihlasit")}</b>
          </ChromeLink>
          <ChromeLink to="/account?v=registrace" className={m.note} {...editableItem(nav, "ucet.registrace")}>
            {t("ucet.registrace")}
          </ChromeLink>
        </>
      )}
      <p className={`${m.note} ${m.t}`} {...editableItem(nav, "ucet.poznamka")}>
        {t("ucet.poznamka")}
      </p>
    </div>
  )
}
