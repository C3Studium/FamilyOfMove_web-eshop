/**
 * Natržený okraj papíru — sdílený tvar pro „trhání" (opona při načtení,
 * přechod hero → čísla). Deterministický: stejné semínko = stejná trhlina
 * na serveru i v prohlížeči, při každém snímku taky.
 *
 * `tornLine` vrací body podél vodorovné čáry: x 0…1 a svislou odchylku
 * (v jednotkách `amp`). Drobné zuby + pár větších zubů, jak se trhá papír.
 */

function rng(seed: number) {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return () => (s = (s * 16807) % 2147483647) / 2147483647
}

export type TornPoint = [x: number, dy: number]

export function tornLine(seed: number, count = 34, amp = 1): TornPoint[] {
  const r = rng(seed)
  const pts: TornPoint[] = []
  let drift = 0
  for (let i = 0; i <= count; i++) {
    // pomalé vlnění + drobné zuby + občas větší zub
    drift = drift * 0.6 + (r() - 0.5) * 0.9
    const tooth = (r() - 0.5) * 0.7
    const big = r() < 0.12 ? (r() < 0.5 ? -1 : 1) * (0.9 + r() * 0.6) : 0
    const jitterX = i === 0 || i === count ? 0 : (r() - 0.5) * (0.6 / count)
    pts.push([i / count + jitterX, (drift + tooth + big) * amp])
  }
  return pts
}

/**
 * `clip-path: polygon()` horní nebo dolní půlky listu roztrženého ve výšce
 * `y` (v %) — body trhliny v % šířky a % výšky. `shift` posune okraj (fringe).
 */
export function tornHalf(line: TornPoint[], y: number, side: "top" | "bottom", shift = 0) {
  const edge = line.map(([x, dy]) => `${(x * 100).toFixed(2)}% ${(y + dy + shift).toFixed(2)}%`)
  return side === "top"
    ? `polygon(0% -2%, 100% -2%, ${edge.slice().reverse().join(", ")})`
    : `polygon(${edge.join(", ")}, 100% 102%, 0% 102%)`
}
