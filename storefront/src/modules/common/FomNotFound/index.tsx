import Image from "next/image"
import type { ReactNode } from "react"

import StreetScene from "@modules/street-scene"
import { SCENE_WORDS } from "@modules/street-scene/words"

import s from "./style.module.scss"

export type NotFoundLink = { href: string; label: ReactNode; primary?: boolean }

/**
 * Stránka nenalezena ve stylu FoM (klient 3. 12. 2026): obří „404", přes ni
 * čárkovaná dráha skoku, která dopad mine, lístek „Spadli jsme vedle."
 * a cesty zpátky. Serverová komponenta bez JavaScriptu — odkazy podává
 * stránka (`renderLink`), aby šly použít `LocalizedClientLink` i holý `Link`
 * v kořenovém `app/not-found.tsx`.
 *
 * Nadpis a věta jsou z bloku `global.nenalezeno` (getNotFoundCopy).
 *
 * Pozadí je všude stejné: vlastní pouliční scéna (`SCENE_WORDS.nenalezeno`)
 * nad papírem z `body`; banner webu (SiteBackdrop) pod ní se schová
 * (`data-fom-404`). `scene={false}` jen tam, kde scénu kreslí už layout
 * (pokladna). `bar` = úzká lišta s logem pro stránky bez hlavičky webu
 * (kořenový not-found, rychlý nákup).
 */
export default function FomNotFound({
  title,
  message,
  links,
  renderLink,
  scene = true,
  bar = false,
}: {
  title: ReactNode
  message: ReactNode
  links: NotFoundLink[]
  renderLink: (link: NotFoundLink, className: string) => ReactNode
  scene?: boolean
  bar?: boolean
}) {
  return (
    <>
      {scene && <StreetScene words={SCENE_WORDS.nenalezeno} />}
      {bar && (
        <header className={s.bar}>
          {renderLink(
            {
              href: "/",
              label: (
                <Image
                  className={s.logo}
                  src="/fom/logo/fom-lockup.svg"
                  alt="Family of Move — domů"
                  width={516}
                  height={228}
                  priority
                  unoptimized
                  data-fom-logo
                />
              ),
            },
            s.brand
          )}
          <span className={s.barTag} aria-hidden="true">
            Chyba 404
          </span>
        </header>
      )}
      <section
        className={s.root}
        aria-labelledby="fom-404-title"
        data-fom-404=""
      >
        <span className={s.ghost} aria-hidden="true">
          Family of Move
        </span>
        <span className={s.lab} data-pos="a" aria-hidden="true">
          g = 9,81 m/s²
        </span>
        <span className={s.lab} data-pos="b" aria-hidden="true">
          dopad: nenalezen
        </span>

        <div className={s.stage} aria-hidden="true">
          <div className={s.digits}>
            <span>4</span>
            <span className={s.zero}>0</span>
            <span>4</span>
          </div>
          {/* Dráha skoku: odraz vlevo, oblouk přes číslice, dopad mimo. */}
          <svg
            className={s.path}
            viewBox="0 0 600 260"
            preserveAspectRatio="none"
          >
            <path d="M14 238 C 120 40, 330 -6, 470 86 S 586 236, 590 262" />
          </svg>
          <i className={s.ball} />
          <span className={s.note}>
            <small>Chyba 404</small>
            Spadli jsme vedle.
          </span>
        </div>

        <div className={s.copy}>
          <p className={s.kicker}>Stránka nenalezena</p>
          <h1 id="fom-404-title" className={s.title}>
            {title}
          </h1>
          <p className={s.message}>{message}</p>
          <nav className={s.links} aria-label="Cesty zpátky">
            {links.map((link, i) => (
              <span key={i} className={s.item}>
                {renderLink(
                  link,
                  link.primary ? `${s.link} ${s.primary}` : s.link
                )}
              </span>
            ))}
          </nav>
        </div>
      </section>
    </>
  )
}
