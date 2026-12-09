import { WORDS, type SceneWord } from "./sceneData"

/**
 * Velká slova scény podle stránky (prototypy: produkt a pokladna mají
 * výchozí `WORDS`, účet prohazuje slova, která by opakovala nadpisy stránky).
 * Kompozice zůstává stejná, mění se jen text.
 */
const swap = (map: Record<string, string>): SceneWord[] =>
  WORDS.map((w) => ({ ...w, s: map[w.s] ?? w.s }))

export const SCENE_WORDS = {
  produkt: WORDS,
  kosik: WORDS,
  pokladna: WORDS,
  /** prototyp fom-account `ACCOUNT_SCENE_WORDS` */
  ucet: swap({ TRÉNINK: "SPOLU", MERCH: "SEZÓNA", "DROP 01": "LEVEL UP" }),
  /** úvodní stránka — scéna mezi kapitolami; slova neopakují nadpisy sekcí */
  domov: swap({ MERCH: "PARTA", "DROP 01": "OD 2012" }),
  /** stránka nenalezena (FomNotFound) — „dopad vedle" */
  nenalezeno: swap({ MERCH: "VEDLE", "DROP 01": "404" }),
} satisfies Record<string, SceneWord[]>
