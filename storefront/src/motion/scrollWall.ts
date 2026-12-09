/**
 * Měkká zeď scrollu: stránka nesjede pod určitou výšku, dokud sekce nedohraje.
 *
 *   const release = holdScroll(() => (hotovo ? Infinity : y))
 *
 * Funkce vrací nejnižší povolený `scrollY` (Infinity = zeď nestojí); čte se
 * při každém posunu, takže zeď sleduje rozvržení i stav sekce.
 *
 * Drží jen uživatelův scroll (kolečko, klávesy, tah prstem) a jen při jízdě
 * dolů PŘES zeď — kdo už je pod ní (skok z lišty kapitol, kotva), toho nikam
 * nevrací. Programové skoky (`scrollTo` po kliknutí) zeď nezastaví.
 *
 * S Lenisem se drží v jeho vlastní události `scroll` (synchronně ve snímku,
 * před vykreslením — žádné cuknutí přes zeď), bez něj nativním `scroll`.
 */

type Limit = () => number

type LenisLike = {
  animatedScroll: number
  on(event: "scroll", fn: () => void): () => void
  scrollTo(target: number, options?: Record<string, unknown>): void
}

const walls = new Set<Limit>()
/** Kdy naposled scrolloval uživatel (kolečko / klávesa / prst). */
let lastInput = -Infinity
/** Lenis po kolečku ještě ~1 s dojíždí — i to je uživatelův scroll. */
const INPUT_MS = 1300
const KEYS = new Set(["ArrowDown", "PageDown", "End", " ", "Spacebar"])

let prevY = 0
let lenisBound: LenisLike | null = null
let offLenis: (() => void) | null = null
let bound = false

const mark = () => {
  lastInput = performance.now()
}
const onKey = (e: KeyboardEvent) => {
  if (KEYS.has(e.key)) mark()
}

const limit = () => {
  let lim = Infinity
  walls.forEach((fn) => {
    const v = fn()
    if (v < lim) lim = v
  })
  return lim
}

const lenisOf = () =>
  (window as unknown as { lenisInstance?: LenisLike }).lenisInstance ?? null

function enforce(y: number, set: (y: number) => void) {
  const prev = prevY
  prevY = y
  if (!walls.size || y <= prev) return
  if (performance.now() - lastInput > INPUT_MS) return
  const lim = limit()
  // jen přejetí zdi shora; pod zdí už je volno
  if (prev <= lim + 1 && y > lim) {
    prevY = lim
    set(lim)
  }
}

function onLenisScroll() {
  const l = lenisBound
  if (!l) return
  enforce(l.animatedScroll, (y) => l.scrollTo(y, { immediate: true, force: true }))
}

function onNativeScroll() {
  // Lenis (i nově vzniklý) má přednost — ten drží zeď uvnitř snímku.
  const l = lenisOf()
  if (l) {
    if (l !== lenisBound) bindLenis(l)
    return
  }
  enforce(window.scrollY, (y) => window.scrollTo(0, y))
}

function bindLenis(l: LenisLike | null) {
  offLenis?.()
  offLenis = null
  lenisBound = l
  if (l) {
    prevY = l.animatedScroll
    offLenis = l.on("scroll", onLenisScroll)
  }
}

function bind() {
  if (bound) return
  bound = true
  prevY = window.scrollY
  window.addEventListener("wheel", mark, { passive: true, capture: true })
  window.addEventListener("touchmove", mark, { passive: true, capture: true })
  window.addEventListener("keydown", onKey, { capture: true })
  window.addEventListener("scroll", onNativeScroll, { passive: true })
  bindLenis(lenisOf())
}

function unbind() {
  if (!bound || walls.size) return
  bound = false
  window.removeEventListener("wheel", mark, { capture: true })
  window.removeEventListener("touchmove", mark, { capture: true })
  window.removeEventListener("keydown", onKey, { capture: true })
  window.removeEventListener("scroll", onNativeScroll)
  bindLenis(null)
}

export function holdScroll(fn: Limit): () => void {
  if (typeof window === "undefined") return () => {}
  walls.add(fn)
  bind()
  return () => {
    walls.delete(fn)
    unbind()
  }
}
