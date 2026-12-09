import { findLenis } from "@c3studium/valecms/motion"

/** Co z Lenisu web používá (zámek posunu, kotvy, obchod, opona). */
export type LenisApi = {
  stop(): void
  start(): void
  resize(): void
  scrollTo(target: number | string | HTMLElement, options?: Record<string, unknown>): void
}

/**
 * Běžící Lenis, nebo null (telefon / tablet na dotyk, Studio, server).
 *
 * Instance je na `window.lenisInstance` (`motion/SmoothScroll`). Ne na
 * `window.lenis`: od Lenisu 1.3 si tu adresu bere knihovna sama jako registr
 * featur — prostý objekt bez metod. `findLenis` z valecms hledá na obou
 * místech a pozná skutečnou instanci podle `stop`/`start`.
 */
export const getLenis = (): LenisApi | null => {
  if (typeof window === "undefined") return null
  return (findLenis() as LenisApi | null) ?? null
}
