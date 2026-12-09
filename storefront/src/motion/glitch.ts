/**
 * Hierarchie glitchů — jedna pravidla pro celý web.
 *
 * Glitch je přízvuk, ne podklad. Tři úrovně, každá slabší a vzácnější:
 *
 *   focus — prvek pod myší / ve fokusu. Nejsilnější (amplituda 1), vždy hned,
 *           jednou při najetí (~0,42 s), pak klid. Nikdy smyčka.
 *   echo  — velké písmo za obsahem (nadpis sekce, slova v pozadí). Polovina síly.
 *           Ozve se ~0,1 s po focus v téže sekci, nebo samo — jen v klidu.
 *   dust  — drobnosti (čísla, popisky, šipky, mikroglitch fotky). Šestina síly,
 *           ~0,14 s. Dozvuk po echo, nebo vzácně samo — jen v klidu.
 *
 * Pravidla volnoběhu (echo/dust samy od sebe):
 *   1. při scrollu nic nového (a ještě REST_MS po něm) — pohyb stránky je dost;
 *   2. dokud dobíhá focus, nic dalšího — pozornost patří prvku pod myší;
 *   3. na celé stránce nejvýš jeden volnoběžný glitch naráz (IDLE_GAP mezi nimi),
 *      echo nejdřív po ECHO_GAP, dust po DUST_GAP;
 *   4. skrytá karta / slabé zařízení (`data-fx="reduced"`) = žádný volnoběh,
 *      focus jen poloviční.
 *
 * Sekce s vlastními smyčkami (Tým, Aktivity) se ptají `mayIdle(tier)`; nové
 * sekce používají `useGlitchScope` (atributy `data-glitch="focus|echo|dust"`).
 */

import { palette } from "@/styles/palette.generated"
import { sfx } from "./sound/engine"

export type Tier = "focus" | "echo" | "dust"

export const TIER: Record<Tier, { amp: number; dur: number }> = {
  focus: { amp: 1, dur: 420 },
  echo: { amp: 0.45, dur: 260 },
  dust: { amp: 0.16, dur: 140 },
}

const REST_MS = 800
const IDLE_GAP = 1400
const ECHO_GAP = 5200
const DUST_GAP = 2600
/** Po focus ještě chvíli klid, než se smí volnoběh. */
const FOCUS_HUSH = 1600

const state = {
  installed: false,
  lastScroll: 0,
  focusUntil: 0,
  lastIdle: 0,
  last: { focus: 0, echo: 0, dust: 0 } as Record<Tier, number>,
}

function install() {
  if (state.installed || typeof window === "undefined") return
  state.installed = true
  window.addEventListener(
    "scroll",
    () => {
      state.lastScroll = performance.now()
    },
    { passive: true }
  )
}

const lowFx = () =>
  typeof document !== "undefined" && document.documentElement.dataset.fx === "reduced"

/** Smí se teď pustit volnoběžný glitch dané úrovně? Když ano, zapíše si ho. */
export function mayIdle(tier: Exclude<Tier, "focus">): boolean {
  install()
  if (document.hidden || lowFx()) return false
  const now = performance.now()
  if (now - state.lastScroll < REST_MS) return false
  if (now < state.focusUntil) return false
  if (now - state.lastIdle < IDLE_GAP) return false
  if (now - state.last[tier] < (tier === "echo" ? ECHO_GAP : DUST_GAP)) return false
  state.lastIdle = now
  state.last[tier] = now
  return true
}

/** Najetí / fokus: hned, a na chvíli umlčí volnoběh. */
export function markFocus() {
  install()
  state.focusUntil = performance.now() + FOCUS_HUSH
}

/** Právě se scrolluje (nebo doznívá)? Pro sekce, které chtějí jen „v klidu". */
export function scrolling() {
  install()
  return performance.now() - state.lastScroll < REST_MS
}

/* ── efekty (Web Animations, vlastnosti `translate` + `filter`) ─────────────
   `translate` se skládá s `transform` prvku, takže glitch nepřepíše rotace
   a posuny, které prvek už má. Po doběhnutí nic nezůstává. */

const rnd = (a: number, b: number) => a + Math.random() * (b - a)
const ACID = palette.fomAcid
const RED = palette.fomRed

const split = (px: number) =>
  `drop-shadow(${px.toFixed(1)}px 0 0 ${ACID}) drop-shadow(${(-px * 0.7).toFixed(1)}px 0 0 ${RED})`

/** Cukne prvkem: posuny po skocích, u echo/focus barevný rozklad. */
export function jolt(el: Element, tier: Tier, { colour = tier !== "dust" } = {}) {
  // Zvuk: focus naplno, echo po focusu napůl; volnoběh (echo samo) jen šeptem,
  // prach na pozadí je tichý.
  if (sfx.on && tier !== "dust") {
    const afterFocus = typeof performance !== "undefined" && performance.now() < state.focusUntil
    sfx.glitch(tier === "echo" && !afterFocus ? "dust" : tier)
  }
  const { amp: base, dur } = TIER[tier]
  const amp = lowFx() ? base * 0.5 : base
  const n = Math.max(2, Math.round(2 + amp * 4))
  const frames: Keyframe[] = []
  for (let k = 0; k < n; k++) {
    const dx = (k % 2 ? 1 : -1) * rnd(0.4, 1) * 9 * amp
    const dy = Math.random() < 0.3 ? rnd(-2, 2) * amp : 0
    frames.push({
      offset: k / n,
      translate: `${dx.toFixed(1)}px ${dy.toFixed(1)}px`,
      filter: colour ? split(rnd(1.5, 4) * amp + 1) : "none",
      opacity: k % 3 === 2 ? 1 - amp * 0.3 : 1,
      easing: "steps(1, end)",
    })
  }
  frames.push({ offset: 1, translate: "0px 0px", filter: "none", opacity: 1 })
  return (el as HTMLElement).animate?.(frames, { duration: dur * (0.85 + Math.random() * 0.3) })
}

/**
 * Focus na složeném prvku: každý díl (`parts`) cukne zvlášť a jinam — rozpadne
 * se na pruhy — a celek dostane barevný rozklad.
 */
export function shatter(whole: Element, parts: Element[]) {
  markFocus()
  sfx.glitch("focus")
  if (!parts.length) return jolt(whole, "focus")
  const { amp, dur } = TIER.focus
  const a = lowFx() ? amp * 0.5 : amp
  parts.forEach((part, i) => {
    const n = 3 + ((Math.random() * 3) | 0)
    const frames: Keyframe[] = []
    for (let k = 0; k < n; k++) {
      const big = Math.random() < 0.25
      const dx = ((k + i) % 2 ? 1 : -1) * rnd(2, big ? 18 : 8) * a
      frames.push({ offset: k / n, translate: `${dx.toFixed(1)}px 0px`, easing: "steps(1, end)" })
    }
    frames.push({ offset: 1, translate: "0px 0px" })
    ;(part as HTMLElement).animate?.(frames, { duration: dur, delay: i * 18 })
  })
  return (whole as HTMLElement).animate?.(
    [
      { filter: split(4 * a), easing: "steps(1, end)" },
      { offset: 0.35, filter: split(-3 * a), easing: "steps(1, end)" },
      { offset: 0.7, filter: split(2 * a), easing: "steps(1, end)" },
      { filter: "none" },
    ],
    { duration: dur }
  )
}
