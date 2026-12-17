"use client"

// Přechod mezi stránkami — scéna Family of Move.
//
// Zespodu vyjede inkoustový arch s natrženou hranou, přes něj přeskáče žlutý
// míček a ručně se napíše, kam se jde („E-shop", „Aktuality"…). Pod archem se
// vymění routa; arch odjede nahoru a nová stránka se prolne dovnitř.
//
// Mechaniku — zachycení kliknutí, čekání na vykreslení nové stránky, pojistky,
// Lenis, Studio — dělá `AppPageVeil`. Animuje se jen obsah stránky
// (`[data-fom-content]` ve FomChrome), ne celý `main`: transform na `main` by
// posunul všechno `position: fixed` uvnitř (lišty, okna, oznámení).

import type { VeilSceneProps } from "@c3studium/valecms/motion"

import { withoutCountry } from "@lib/util/shop-path"
import { useEffect } from "react"

import { sfx } from "./sound/engine"

import AppPageVeil from "./AppPageVeil"
import styles from "./PageTransition.module.scss"

/** Kam se jde — krátký nápis do scény podle cesty (bez kódu země). */
const DESTINATIONS: [RegExp, string][] = [
  [/^\/$/, "Domů"],
  [/^\/store/, "E-shop"],
  [/^\/products\//, "Merch"],
  [/^\/aktuality/, "Aktuality"],
  [/^\/cart/, "Košík"],
  [/^\/checkout/, "Pokladna"],
  [/^\/account/, "Účet"],
  [/^\/(podpora|dotazy)/, "Podpora"],
  [/^\/(smluvni-podminky|ochrana-osobnich-udaju|cookies|reklamacni-rad|doprava-a-platba|odstoupeni-od-smlouvy|reklamacni-protokol)/, "Pravidla"],
]

const nameFor = (path: string) => {
  const clean = withoutCountry(path)
  return DESTINATIONS.find(([pattern]) => pattern.test(clean))?.[1] ?? "Family of Move"
}

function Scene({ phase, name }: VeilSceneProps) {
  /* Zvuky přechodu: arch vyjede (závan nahoru), míček přeskáče, arch
     odjede (závan) — stejná rodina jako svisty 3D scény a kapitol. */
  useEffect(() => {
    if (phase === "cover") sfx.whoosh(1, 0.55, 0.26)
    else if (phase === "walk") {
      const a = window.setTimeout(() => sfx.hop(0.5, -0.3), 120)
      const b = window.setTimeout(() => sfx.hop(0.35, 0.3), 330)
      return () => {
        window.clearTimeout(a)
        window.clearTimeout(b)
      }
    } else if (phase === "final") sfx.whoosh(-1, 0.6, 0.22)
    return undefined
  }, [phase])

  return (
    <div className={styles.veil} data-phase={phase}>
      <div className={styles.sheet}>
        <div className={styles.grain} />
        <div className={styles.center}>
          <span className={styles.ball} />
          <span className={styles.name}>{name}</span>
          <svg className={styles.stroke} viewBox="0 0 220 20" preserveAspectRatio="none" focusable="false">
            <path d="M3 13c38-6 77-9 116-7 33 1 65 4 98 1" pathLength="1" />
          </svg>
        </div>
      </div>
    </div>
  )
}

/** Účet je jedna aplikace: mezi jeho sekcemi bez závoje — lišta stojí a panel
 *  změní rozvržení sám (FomAccount/AnimatedLayout). Ven z účtu závoj zůstává. */
const ACCOUNT = /^\/account(\/|$)/
const insideAccount = (anchor: HTMLAnchorElement) => {
  try {
    const to = new URL(anchor.href, window.location.href)
    if (to.origin !== window.location.origin) return false
    return ACCOUNT.test(withoutCountry(window.location.pathname)) && ACCOUNT.test(withoutCountry(to.pathname))
  } catch {
    return false
  }
}

export default function PageTransition() {
  // Časy v ms: arch nahoru, nejkratší držení, dojezd; pak prolnutí stránky.
  return (
    <AppPageVeil
      scene={Scene}
      target="[data-fom-content]"
      nameFor={nameFor}
      shouldIntercept={(anchor) => !insideAccount(anchor)}
      cover={480}
      walk={420}
      final={120}
      reveal={{ mode: "fade", duration: 0.5 }}
    />
  )
}
