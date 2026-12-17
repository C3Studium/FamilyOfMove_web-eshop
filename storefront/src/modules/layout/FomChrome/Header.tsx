"use client"

import { editable } from "@c3studium/valecms/edit"
import { useMotionValueEvent } from "framer-motion"
import { usePageScrollY } from "@/motion/page-scroll"
import Image from "next/image"
import { Fragment, useEffect, useRef, useState } from "react"

import { useEditRerender } from "@lib/hooks/use-edit-rerender"
import FomLogoHover from "@/motion/fom-loader/LogoHover"
import { itemText } from "@lib/util/site-copy"
import { editableItem } from "@modules/common/components/cms-text"

import { preloadAbout } from "./About"
import ChromeLink from "./ChromeLink"
import { useChrome } from "./context"
import { FAQ_COPY, NAV, QUICK } from "./copy"
import { activityKeyOf } from "./activities"
import { ArrowIcon, BoltIcon, CartIcon, SearchIcon, UserIcon } from "./icons"
import { useLastPlace } from "./lastPlace"
import SoundSwitch from "./SoundSwitch"
import ThemeSwitch from "./ThemeSwitch"
import type { Panel } from "./types"

import styles from "./header.module.scss"

type NavKey = keyof typeof NAV

/**
 * Odkazy uprostřed (klient 3. 12. 2026): Aktivity a O nás otvírají okna
 * chromu (rychlý vstup, tým), zbytek jsou stránky. Galerie a FAQ z lišty
 * zmizely — FAQ má vlastní lištu dole.
 */
const LINKS: ({ label: NavKey; panel: Panel } | { label: NavKey; to: string })[] = [
  { label: "odkaz.aktivity", panel: "quick" },
  { label: "odkaz.o-nas", panel: "about" },
  { label: "odkaz.aktuality", to: "/aktuality" },
  { label: "odkaz.e-shop", to: "/store" },
  { label: "odkaz.kontakt", to: "/podpora" },
]

/** Černý tah štětcem pod „Košík (n)" — roztřepené konce, zvlněné hrany. */
const BRUSH =
  "polygon(1% 20%, 5% 6%, 21% 10%, 37% 3%, 54% 8%, 70% 2%, 87% 7%, 97% 1%, 99% 21%, 96% 38%, 100% 56%, 97% 75%, 99% 93%, 84% 98%, 66% 93%, 48% 99%, 31% 94%, 14% 98%, 3% 93%, 0 76%, 3% 58%, 0 40%)"

const pocet = (count: number) =>
  count === 1 ? "položka" : count > 1 && count < 5 ? "položky" : "položek"

/**
 * Hlavička: logo se štítkem, odkazy uprostřed, vpravo pole hledání, účet
 * a černý „Košík (n)". Lepí se nahoru (`position: sticky`, výška `--fom-nav`).
 * Na telefonu jen logo a „1. trénink zdarma" a při posunu dolů zajede;
 * ovládání je ve spodní liště. Od tabletu do 1199 px na šířku jsou odkazy
 * schované za burgerem a Aktivity má žluté tlačítko vpravo.
 */
export default function Header() {
  useEditRerender()
  const { data, open, show, toggle, href } = useChrome()
  const nav = data.blocks.nav
  const t = (label: NavKey) => itemText(nav, label, NAV[label] as string)
  const count = data.cart?.count ?? 0
  const findRef = useRef<HTMLButtonElement>(null)

  const tag = nav?.accent?.filter((line) => line?.trim()).length
    ? nav.accent.filter((line) => line?.trim())
    : [...NAV.tag]

  /* Telefon: dolů = schovat, nahoru (o 8 px) = ukázat. Scroll z framer-motion
     (jeden sdílený posluchač, dávkovaný do jeho snímku), ne vlastní smyčka. */
  const [up, setUp] = useState(false)
  const scrollY = usePageScrollY()
  const y0 = useRef(0)
  useMotionValueEvent(scrollY, "change", (y) => {
    if (y < 120 || y < y0.current - 8) setUp(false)
    else if (y > y0.current + 8) setUp(true)
    if (Math.abs(y - y0.current) > 8) y0.current = y
  })

  /* „/" kdekoli na stránce otevře hledání (mimo pole formulářů a otevřená okna). */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.defaultPrevented || open) return
      const el = document.activeElement as HTMLElement | null
      if (el && (/INPUT|TEXTAREA|SELECT/.test(el.tagName) || el.isContentEditable)) return
      event.preventDefault()
      const visible = findRef.current?.offsetParent ? findRef.current : null
      show("search", visible)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, show])

  const cartLabel = t("kosik")

  const signedIn = Boolean(data.customer)
  const { last, here } = useLastPlace(signedIn)
  const inAccount = /^\/account(\/|$)/.test(here)
  const back = last
    ? last
    : inAccount
        ? null
        : { to: "/account", label: t("zpet.ucet") }

  return (
    <header className={styles.nav} data-fom-header data-up={(up && !open) || undefined}>
      {/* Počítač: vlevo štítky ve sloupci | odkazy, logo uprostřed, nástroje vpravo. */}
      <div className={styles.left}>
        <span className={styles.tag}>
          {tag.map((line, index) => {
            const key = activityKeyOf(line)
            return key ? (
              <button
                key={`${line}-${index}`}
                type="button"
                data-activity={key}
                aria-haspopup="dialog"
                {...editable(nav, `accent.${index}`)}
              >
                {line}
              </button>
            ) : (
              <span key={`${line}-${index}`} {...editable(nav, `accent.${index}`)}>
                {line}
              </span>
            )
          })}
        </span>

      <nav className={styles.links} aria-label="Hlavní">
        {LINKS.map((link, index) => (
          <Fragment key={link.label}>
            {index > 0 && <i aria-hidden="true">/</i>}
            {"panel" in link ? (
              <button
                type="button"
                aria-haspopup="dialog"
                aria-controls={`fom-${link.panel}`}
                aria-expanded={open === link.panel}
                data-quick-anchor={link.panel === "quick" || undefined}
                onPointerEnter={link.panel === "about" ? preloadAbout : undefined}
                onFocus={link.panel === "about" ? preloadAbout : undefined}
                onClick={(event) => toggle(link.panel, event.currentTarget)}
                {...editableItem(nav, link.label)}
              >
                {t(link.label)}
              </button>
            ) : (
              <ChromeLink to={link.to} {...editableItem(nav, link.label)}>
                {t(link.label)}
              </ChromeLink>
            )}
          </Fragment>
        ))}
      </nav>
      </div>

      <ChromeLink to="/" className={styles.brand} aria-label="Family of Move — domů">
        <Image
          className={styles.logo}
          src="/fom/logo/fom-lockup.svg"
          alt="Family of Move"
          width={516}
          height={228}
          priority
          unoptimized
          data-fom-logo
        />
        {/* Míček na najetí myší; `data-fom-logo` je cíl, kam doletí opona. */}
        <FomLogoHover />
      </ChromeLink>

      <div className={styles.tools}>
        {/* Pole hledání: vypadá jako vstup, otevře okno hledání (tam se píše). */}
        <button
          ref={findRef}
          type="button"
          className={styles.find}
          aria-label={t("dok.hledat") || "Hledat"}
          aria-haspopup="dialog"
          aria-controls="fom-search"
          aria-expanded={open === "search"}
          aria-keyshortcuts="/"
          data-testid="nav-search-link"
          onClick={(event) => show("search", event.currentTarget)}
        >
          <SearchIcon />
          <span className={styles.findText} {...editableItem(nav, "hledat.vzor")}>
            {t("hledat.vzor")}
          </span>
          <kbd aria-hidden="true">/</kbd>
        </button>

        {/* FAQ — jen tablet naležato, kde dole není lišta „Máš otázku?". */}
        <button
          type="button"
          className={styles.faq}
          aria-label={itemText(data.blocks.faq, "lista", FAQ_COPY.lista)}
          aria-haspopup="dialog"
          aria-controls="fom-faq"
          aria-expanded={open === "faq"}
          onClick={(event) => toggle("faq", event.currentTarget)}
        >
          <span {...editableItem(data.blocks.faq, "lista.tlacitko")}>
            {itemText(data.blocks.faq, "lista.tlacitko", FAQ_COPY["lista.tlacitko"]).replace(/\s*[↑↓]\s*$/, "")}
          </span>
        </button>

        <SoundSwitch />
        <ThemeSwitch />

        <button
          type="button"
          className={styles.acc}
          data-acc
          aria-label={t("ucet")}
          aria-controls="fom-acc"
          aria-expanded={open === "acc"}
          data-testid="nav-account-link"
          onClick={(event) => toggle("acc", event.currentTarget)}
        >
          <UserIcon />
          <span {...editableItem(nav, "ucet")}>{t("ucet")}</span>
        </button>

        <a
          className={styles.cart}
          href={href("/cart")}
          style={{ clipPath: BRUSH }}
          aria-label={`${cartLabel}, ${count} ${pocet(count)}`}
          aria-haspopup="dialog"
          aria-controls="fom-cart"
          data-testid="nav-cart-link"
          data-plny={count > 0 || undefined}
          // Opona přechodu chytá odkazy už v zachytávací fázi — tenhle otvírá šuplík.
          data-no-veil
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
            event.preventDefault()
            show("cart", event.currentTarget)
          }}
        >
          <CartIcon />
          <span className={styles.cartText} {...editableItem(nav, "kosik")}>
            {cartLabel}
          </span>
          <b>({count})</b>
        </a>

        {/* Aktivity — jen tam, kde jsou odkazy schované za burgerem (900–1199 px). */}
        <button
          type="button"
          className={styles.quick}
          aria-haspopup="dialog"
          aria-controls="fom-quick"
          aria-expanded={open === "quick"}
          onClick={(event) => toggle("quick", event.currentTarget)}
        >
          <BoltIcon />
          <span {...editable(data.blocks.quick, "title")}>
            {data.blocks.quick?.title?.trim() || QUICK.title}
          </span>
        </button>
      </div>

      {/* Nepřihlášený: „1. trénink zdarma". Přihlášený: kde byl naposledy
          (jinak „Můj účet"; v účtu bez minulého místa nic). */}
      {!signedIn ? (
        <ChromeLink to="#aktivity" className={styles.trial}>
          <span {...editableItem(nav, "zkusebni")}>{t("zkusebni")}</span>
          <ArrowIcon />
        </ChromeLink>
      ) : back ? (
        <ChromeLink to={back.to} className={styles.trial} data-back aria-label={`Zpět na ${back.label}`}>
          <ArrowIcon />
          <span>{back.label}</span>
        </ChromeLink>
      ) : null}

      <button
        type="button"
        className={styles.burger}
        aria-label={t("menu.nadpis")}
        aria-expanded={open === "menu"}
        aria-controls="fom-menu"
        data-testid="nav-menu-button"
        onClick={(event) => toggle("menu", event.currentTarget)}
      >
        <i />
        <i />
        <i />
      </button>
    </header>
  )
}
