/**
 * Kam doscrollovat, aby kapitola úvodní stránky stála na místě: rozpěrka
 * (poslední potomek obalu) dosáhne spodní hrany zastavené sekce (`--top` +
 * výška obsahu) — stejný bod, odkud Chapter počítá vlastní úsek. Nástup po
 * zastavení (`--intro`, skoky karet aktivit) se přeskočí, sekce je hotová.
 * Tým a čísla se skládají až ve vlastním úseku (`--own`) — skočit na jeho
 * konec, kde je všechno vidět; na začátku je scéna prázdná.
 */
export function chapterStopY(el: HTMLElement) {
  const spacer = (el.lastElementChild as HTMLElement | null) ?? el
  const spTop = spacer.getBoundingClientRect().top + window.scrollY
  const px = (name: string) => parseFloat(el.style.getPropertyValue(name)) || 0
  const edge = px("--top") + ((el.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0)
  const own = el.hasAttribute("data-paste-in") || el.hasAttribute("data-pan-in") ? px("--own") : 0
  return Math.max(0, Math.round(spTop - edge + px("--intro") + own) + 2)
}

/**
 * Kotva (`#tym`, `#aktivity`) uvnitř přišpendlené kapitoly: poloha prvku
 * nestačí — tým přijíždí zprava a do konce jízdy leží na místě aktivit.
 * `null` = obyčejná kotva (telefon, jiná stránka), skočit na prvek.
 */
export function anchorStopY(el: HTMLElement): number | null {
  const chapter = el.closest<HTMLElement>("[data-nav][data-pin]")
  return chapter ? chapterStopY(chapter) : null
}
