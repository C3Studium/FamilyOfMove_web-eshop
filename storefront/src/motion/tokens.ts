/**
 * Pohybový slovník webu — jedno místo pro křivky, pružiny a doby.
 *
 * Hrubý styl (natržené okraje, glitche, fix) potřebuje hladký pohyb pod sebou:
 *
 *   vyhlazené  — scroll (Lenis), věci jedoucí se scrollem (`SPRING.follow`),
 *                kroužek kurzoru, náklon pozadí, nástupy (`EASE.out`, 0,9–1,2 s),
 *                najetí 0,25 s / odjetí 0,5 s
 *   přímé      — ukazatel, klik, stisk, psaní, začátek otevírání okna (bez zpoždění)
 *   glitch     — jen přízvuk: při načtení, střihu záběru, dosednutí sekce, najetí
 *                (pravidla a úrovně v `./glitch`)
 *
 * CSS má totéž v tokenech (`styles/system/_colors.scss`): `--fom-out`,
 * `--fom-enter`, `--fom-hover-in`, `--fom-hover-out`.
 */

/** cubic-bezier křivky (framer `ease`, WAAPI `easing` přes `css()`). */
export const EASE = {
  /** nástupy, odkrytí, dojezdy — rychlý start, dlouhé usazení */
  out: [0.16, 1, 0.3, 1] as const,
  /** symetrické předávky (střih → střih) */
  inOut: [0.76, 0, 0.24, 1] as const,
}

export const css = (curve: readonly number[]) => `cubic-bezier(${curve.join(", ")})`

/** Pružiny pro `useSpring` (framer). */
export const SPRING = {
  /** věci jedoucí se scrollem: kamera scény, paralaxa — bez kmitání */
  follow: { stiffness: 110, damping: 29, mass: 1 },
  /** pomalejší vrstva vzadu (pozadí, velké písmo) */
  drift: { stiffness: 70, damping: 26, mass: 1 },
}

/** Doby v sekundách. */
export const DUR = {
  enter: 1.0,
  hoverIn: 0.25,
  hoverOut: 0.5,
}
