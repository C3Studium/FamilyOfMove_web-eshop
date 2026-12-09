"use client"

import Image from "next/image"
import { Suspense, useEffect, useRef } from "react"
import { StoreCart, StoreRegion } from "@medusajs/types"

import LocalizedClientLink from "@modules/common/components/localized-client-link"
import Cart from "@modules/common/icons/cart"

import CartButton from "../cart"
import RegionsSelect from "../regions"
import styles from "./style.module.scss"

/**
 * Kolik místa si lišta bere u spodní hrany — pro ty, kdo nad ní musí stát.
 *
 * Ukotvené prvky (pruh s oznámením, cookie lišta) potřebují vědět, kde lišta
 * končí, jinak jim leží přes sebe. Podmínka, kdy je lišta vidět, je přitom
 * tříčlenná (skrytá na v(md) i h(xs), zase zapnutá na phs) a opsat ji do
 * dalších dvou stylopisů by znamenalo tři místa, která se rozejdou při první
 * změně stopu.
 *
 * Lišta proto svou míru zveřejní sama, stejně jako to dělá pruh s oznámením
 * přes `--shop-banner-height`. Kdo ji potřebuje, přečte si ji s nulovou
 * náhradou — a když je lišta skrytá, dostane nulu, protože se proměnná
 * odstraní.
 */
const CLEARANCE_VAR = "--nav-bottom-clearance"

type MobileBarProps = {
  cart: StoreCart | null
  regions: StoreRegion[]
  wishlistItems?: any[]
}

/**
 * The phone bottom bar: the shop's own controls, within reach of a thumb.
 *
 * Its own markup rather than the top bar's `.navbar__right` moved with CSS. Repositioning that
 * element meant the two layouts had to share one set of children, which is exactly what they
 * should not do — the top bar drops the country selector and the wishlist for width, and down
 * here there is room for both.
 *
 * The links carry this module's classes and none of the navbar's. That is deliberate: reusing
 * `navbar__utility-link` and `navbar__cart` meant every rule written for a dense row of six
 * controls under a mouse landed here too — 36px marks, a count set beside the cart icon instead
 * of on it — and each one had to be overridden from the outside. Four equal slots, sized here,
 * with nothing to undo.
 *
 * It still renders inside `<nav class="navbar">`: the country selector brings its own dropdown,
 * which is styled as a descendant of `.navbar`, and that is worth keeping.
 */
export default function MobileBar({
  cart,
  regions,
  wishlistItems = [],
}: MobileBarProps) {
  const barRef = useRef<HTMLDivElement>(null)
  const publishedRef = useRef<string | null>(null)

  /*
   * Míra se čte z DOM, ne z konstant v CSS: lišta je na některých stopech
   * skrytá přes `display: none`, a tehdy má výšku nula — což je přesně ta
   * odpověď, kterou mají čtenáři dostat. ResizeObserver, protože výška se
   * mění i bez přemountování (otočení telefonu, jiný stop).
   *
   * Zápis jde rovnou do DOM a nikdy do stavu — publikovat číslo, na které
   * by rodič překresloval, je způsob, jak z jedné změny velikosti udělat
   * smyčku. `publishedRef` drží poslední zapsanou hodnotu, takže pozorování,
   * které nic nezměnilo, nic nestojí.
   */
  useEffect(() => {
    const root = document.documentElement
    const el = barRef.current

    const withdraw = () => {
      root.style.removeProperty(CLEARANCE_VAR)
      publishedRef.current = null
    }

    if (!el) {
      withdraw()
      return
    }

    const publish = () => {
      const vyska = el.getBoundingClientRect().height
      if (!vyska) {
        withdraw()
        return
      }

      /* Vyřešené `bottom` lišty v px, ne surová proměnná: `--nav-bottom-inset` je
         `calc(12px * var(--bar-scale))` a parseFloat("calc(…)") je NaN, takže
         odsazení vypadávalo a zveřejněná vůle byla o ~12 px menší, než lišta
         opravdu zabírá (změřeno 13. 11. 2026: 59 px místo 71 na tabletu). */
      const odsazeni = parseFloat(getComputedStyle(el).bottom)
      const next = `${Math.round(vyska + (Number.isFinite(odsazeni) ? odsazeni : 0))}px`
      if (next === publishedRef.current) return
      publishedRef.current = next
      root.style.setProperty(CLEARANCE_VAR, next)
    }

    publish()

    /* Zvednutí nad sbalenou lištou Safari mění `bottom`, ne velikost —
       ResizeObserver to nevidí. Hlídač okna o tom pošle událost. Před
       kontrolou ResizeObserveru: Safari do 13.1 ho nemá a i tam musí
       lišta svou vůli přepočítat. */
    /* Lišta se k nové výšce posouvá přechodem 0,25 s — změřit i po něm. */
    let poPrechodu = 0
    const publishAfterLift = () => {
      publish()
      window.clearTimeout(poPrechodu)
      poPrechodu = window.setTimeout(publish, 320)
    }
    window.addEventListener("shop:viewport", publishAfterLift)
    window.addEventListener("resize", publish)

    if (typeof ResizeObserver === "undefined") {
      return () => {
        window.clearTimeout(poPrechodu)
        window.removeEventListener("shop:viewport", publishAfterLift)
        window.removeEventListener("resize", publish)
        withdraw()
      }
    }

    const observer = new ResizeObserver(publish)
    observer.observe(el)
    return () => {
      observer.disconnect()
      window.clearTimeout(poPrechodu)
      window.removeEventListener("shop:viewport", publishAfterLift)
      window.removeEventListener("resize", publish)
      withdraw()
    }
  }, [])

  return (
    <div
      ref={barRef}
      className={`${styles.root} navbar__bottomBar`}
      aria-label="Rychlé ovládání obchodu"
    >
      <div className={`${styles.slot} ${styles.regionSlot}`}>
        <RegionsSelect regions={regions} />
      </div>

      <div className={styles.slot}>
        <LocalizedClientLink
          href="/account/wishlist"
          className={styles.link}
          aria-label="Oblíbené produkty"
        >
          <Image
            src="/assets/icons/bookmark.svg"
            alt=""
            width={24}
            height={24}
            className={styles.icon}
          />
          {wishlistItems.length > 0 && (
            <span className={styles.count}>{wishlistItems.length}</span>
          )}
        </LocalizedClientLink>
      </div>

      <div className={`${styles.slot} ${styles.cartSlot}`}>
        <Suspense
          fallback={
            <LocalizedClientLink
              className={styles.link}
              href="/cart"
              aria-label="Košík"
              data-testid="nav-cart-link"
            >
              <Cart size="24" />
            </LocalizedClientLink>
          }
        >
          <CartButton cart={cart} />
        </Suspense>
      </div>

      <div className={styles.slot}>
        <LocalizedClientLink
          href="/account"
          className={styles.link}
          aria-label="Uživatelský účet"
        >
          <Image
            src="/assets/icons/user.svg"
            alt=""
            width={24}
            height={24}
            className={styles.icon}
          />
        </LocalizedClientLink>
      </div>
    </div>
  )
}
