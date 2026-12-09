/**
 * Najetí na dlaždici rychlého vstupu (desktop, najetí / fokus / klávesa).
 *
 * Dřív se přes dlaždici odvinula lepicí páska; od 3. 12. 2026 se dlaždice jen
 * „vytrhne" — okraje se natrhnou (clip-path --tr → --tt, světlý lem v
 * rail.module.scss), krátce cukne a zašustí papír. Prvky [data-tape] v Rail.tsx
 * zůstávají schované (display: none).
 */

import { sfx } from "@/motion/sound/engine"

function parts(tile: HTMLElement) {
  const tape = tile.querySelector<HTMLElement>("[data-tape]")
  const lip = tile.querySelector<HTMLElement>("[data-tape-lip]")
  return tape && lip ? { tape, lip } : null
}

/** Dlaždice se „vytrhne": cuk a šustnutí papíru. */
export function tapeIn(tile: HTMLElement, index: number, reduced: boolean) {
  const p = parts(tile)
  if (p) {
    p.tape.style.opacity = "0"
    p.lip.style.opacity = "0"
  }
  if (reduced) return
  sfx.tape("rip", 0.6)
  tile.animate(
    [
      { translate: "0 0", rotate: "0deg" },
      { translate: "-2px -1px", rotate: `${index % 2 ? 0.5 : -0.5}deg`, offset: 0.35 },
      { translate: "0.5px 0.5px", rotate: "0deg", offset: 0.7 },
      { translate: "0 0", rotate: "0deg" },
    ],
    { duration: 260, easing: "ease-out", composite: "add" }
  )
}

/** Odchod z dlaždice: okraje se srovnají (CSS), bez zvuku. */
export function tapeOut(tile: HTMLElement, reduced: boolean) {
  void reduced
  delete tile.dataset.tape
}
