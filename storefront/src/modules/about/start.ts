/**
 * Kam se má okno „O nás" po otevření natočit — nastaví ho, kdo okno otvírá
 * (nástěnka týmu na úvodní stránce: klik na člověka), přečte AboutOverlay
 * jednou při vzniku prstence. Bez Reactu: okno se načítá líně (dynamic).
 */
type Start = { id: string; name: string }

let start: Start | null = null

export function setAboutStart(next: Start | null) {
  start = next
}

export function takeAboutStart(): Start | null {
  const s = start
  start = null
  return s
}
