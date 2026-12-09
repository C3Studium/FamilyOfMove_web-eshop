/**
 * Částka nebo množství z Medusy → číslo. JEDNO místo (B1, 2. 12. 2026).
 *
 * Medusa vrací čísla ve třech podobách: číslo, řetězec a BigNumber — v odpovědi
 * `query.graph` jako objekt `{ value, numeric_, raw_ }`, jinde jako instance
 * s `numeric`. Dřív to každý soubor převáděl po svém (26 kopií v 18 verzích);
 * některé vracely NaN, jiné neznaly `raw_` — a právě tudy prošla chyba, kvůli
 * které nevznikaly zásilky (BigNumber místo čísla).
 *
 * Pravidlo: co nejde přečíst jako konečné číslo, je 0. Čistý modul bez
 * závislostí — smí ho importovat i administrace (browser-safe-imports).
 */
export const toNumber = (value: unknown): number => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0
  }
  if (typeof value === "string") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>
    return toNumber(source.value ?? source.numeric_ ?? source.numeric ?? source.raw_ ?? source.raw ?? 0)
  }
  return 0
}
