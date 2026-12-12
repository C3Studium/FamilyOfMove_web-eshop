/**
 * Device tier — dnes jen pohled na režim FX enginu (src/fx/core), pro kód, který
 * zná tři stupně:
 *
 *   high  ← fx „high"
 *   mid   ← fx „default"
 *   low   ← fx „lite" / „static"  (low = platí i všechna pravidla `reduced-fx`)
 *
 * O režimu rozhoduje engine (cookie, detekce, hlídač snímků); tady se jen
 * převádí a píše na `<html data-tier>`. Společný čas (motion/ticker) čte tier
 * v každém snímku, takže snížení režimu platí okamžitě.
 */
import { demoteFx, fxMode, initFx, onFx, type FxMode } from "@/fx/core"

export type Tier = "high" | "mid" | "low"

const toTier = (m: FxMode): Tier => (m === "high" ? "high" : m === "default" ? "mid" : "low")

let current: Tier | null = null
const listeners = new Set<(t: Tier) => void>()

function stamp(t: Tier) {
  if (typeof document === "undefined") return
  const root = document.documentElement
  root.dataset.tier = t
  // low = every `@include reduced-fx` rule applies too (blur, blend, grain, idle glitches, still scenes)
  if (t === "low") root.dataset.fx = "reduced"
}

let wired = false
function wire() {
  if (wired || typeof window === "undefined") return
  wired = true
  initFx()
  onFx((s) => {
    const t = toTier(s.mode)
    if (t === current) return
    current = t
    stamp(t)
    listeners.forEach((fn) => fn(t))
  })
}

export function getTier(): Tier {
  if (typeof window === "undefined") return "mid"
  wire()
  const t = toTier(fxMode())
  if (t !== current) {
    current = t
    stamp(t)
  }
  return t
}

/** Po změně `data-fx` (GPU probe) — engine už rozhoduje sám; jen zajistí start. */
export function refreshTier() {
  getTier()
}

/** One step down (watchdog). Returns the new tier. */
export function demoteTier(): Tier {
  wire()
  return toTier(demoteFx("tier-demote"))
}

export function onTier(fn: (t: Tier) => void) {
  wire()
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
