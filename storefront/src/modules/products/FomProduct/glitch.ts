/*
 * „Clothing glitch" z prototypu (vanilla/clothing-glitch.js): dvě kopie fotky
 * nad sebou, krátké pruhy přes `clip-path` posunuté do stran, druhá kopie
 * do žluta. Web Animations API, nic se nepřekresluje v Reactu.
 */

export type GlitchOptions = { duration?: number; strength?: number; shift?: number }

const rand = (a: number, b: number) => a + Math.random() * (b - a)

export function glitchLayers(
  layers: (HTMLElement | null)[],
  { duration = 550, strength = 1, shift = 6 }: GlitchOptions = {}
): Promise<void> {
  const live = layers.filter((layer): layer is HTMLElement => Boolean(layer?.animate))
  if (!live.length) return Promise.resolve()
  const steps = Math.max(3, Math.round(4 + strength * 2))

  return Promise.all(
    live.map((layer, li) => {
      const frames: Keyframe[] = []
      for (let k = 0; k < steps; k++) {
        const top = rand(0, 92)
        const h = rand(3, 5 + 9 * strength)
        const dir = (k + li) % 2 ? 1 : -1
        frames.push({
          offset: k / steps,
          opacity: li ? 0.32 : 0.5,
          clipPath: `inset(${top.toFixed(1)}% 0 ${Math.max(0, 100 - top - h).toFixed(1)}% 0)`,
          transform: `translateX(${(dir * rand(0.3, 1) * shift * strength).toFixed(1)}px)`,
          easing: "steps(1, end)",
        })
      }
      frames.push({ offset: 1, opacity: 0, clipPath: "inset(0 0 100% 0)", transform: "none" })
      return layer
        .animate(frames, { duration })
        .finished.then(() => undefined)
        .catch(() => undefined)
    })
  ).then(() => undefined)
}

/** Restartuje jednorázovou CSS animaci (třída `name`) — „glitch" nadpisu. */
export function restartClass(el: HTMLElement | null, name: string) {
  if (!el) return
  el.classList.remove(name)
  void el.offsetWidth
  el.classList.add(name)
}
