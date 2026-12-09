/**
 * Device tier — one answer for "how much motion does this machine get".
 *
 *   high  desktop / laptop with a capable GPU (data-fx="full") and 8+ cores
 *         → smooth lane at the display rate (120 / 144 Hz panels run at their rate)
 *   mid   phones, tablets, thinner laptops → smooth lane capped to 60
 *   low   weak GPU, ≤ 4 cores, data saver, or demoted by the watchdog
 *         → smooth lane 60, film and glitch lanes at 12, scenes go still
 *
 * Written to `<html data-tier>` so CSS can tone itself down too. The shared clock
 * (motion/ticker) reads it every frame, so a demotion takes effect immediately.
 */

export type Tier = "high" | "mid" | "low"

const ORDER: Tier[] = ["high", "mid", "low"]
let current: Tier | null = null
const listeners = new Set<(t: Tier) => void>()

function detect(): Tier {
  if (typeof window === "undefined") return "mid"
  const nav = navigator as Navigator & { connection?: { saveData?: boolean }; deviceMemory?: number }
  const root = document.documentElement
  const touch = matchMedia("(hover: none) and (pointer: coarse)").matches
  const cores = nav.hardwareConcurrency || 0
  const memory = nav.deviceMemory || 0
  if (nav.connection?.saveData) return "low"
  if (cores > 0 && cores <= 4) return "low"
  if (memory > 0 && memory < 4) return "low"
  if (touch) return "mid"
  // data-fx is the GPU probe (lib/hooks/use-shaders-enabled); "reduced" on a desktop = weak GPU
  if (root.dataset.fx === "reduced" && root.dataset.fxReason !== "unknown") return "low"
  if (cores >= 8) return "high"
  return "mid"
}

function stamp(t: Tier) {
  if (typeof document === "undefined") return
  const root = document.documentElement
  root.dataset.tier = t
  // low = every `@include reduced-fx` rule applies too (blur, blend, grain, idle glitches, still scenes)
  if (t === "low") root.dataset.fx = "reduced"
}

export function getTier(): Tier {
  if (!current) {
    current = detect()
    stamp(current)
  }
  return current
}

/** Re-read the device (after the GPU probe stamped data-fx). Never raises a demoted tier. */
export function refreshTier() {
  const before = current
  const next = detect()
  if (before && ORDER.indexOf(next) < ORDER.indexOf(before)) return
  current = next
  stamp(next)
  if (before !== next) listeners.forEach((fn) => fn(next))
}

/** One step down (watchdog). Returns the new tier. */
export function demoteTier(): Tier {
  const t = getTier()
  const next = ORDER[Math.min(ORDER.length - 1, ORDER.indexOf(t) + 1)]
  if (next !== t) {
    current = next
    stamp(next)
    listeners.forEach((fn) => fn(next))
  }
  return next
}

export function onTier(fn: (t: Tier) => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
