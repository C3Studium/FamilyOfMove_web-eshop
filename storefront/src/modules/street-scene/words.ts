import { ITEMS, WORDS, type SceneItem, type SceneWord } from "./sceneData"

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

/**
 * Průvodci přihláškou (Kroužky, Tábory, Workshopy): stejná scéna jako za
 * stránkou, jen bez merche — slova i poznámky o dropu nahradí aktivita.
 */
const ACTIVITY_SWAP: Record<"krouzky" | "tabory" | "workshopy", Record<string, string>> = {
  krouzky: { MERCH: "KROUŽEK", "DROP 01": "KAŽDÝ TÝDEN" },
  tabory: { MERCH: "LÉTO", "DROP 01": "TÁBOR" },
  workshopy: { MERCH: "WORKSHOP", "DROP 01": "PRO VŠECHNY" },
}

export const activityWords = (key: keyof typeof ACTIVITY_SWAP) => swap(ACTIVITY_SWAP[key])

/** Poznámky a popisky scény bez merche (drop, limitka, FIG. 01 — MERCH). */
export const ACTIVITY_ITEMS: SceneItem[] = ITEMS.map((o) => {
  if (o.t === "note" && o.a === "drop 01") return { ...o, a: "tip", b: "první trénink zdarma" }
  if (o.t === "cap" && /MERCH|DROP/.test(o.s)) return { ...o, s: o.s.includes("MERCH") ? "FIG. 01 — POHYB" : "SEZÓNA 2026/27" }
  if (o.t === "pen" && /drop/.test(o.s)) return { ...o, s: "vrať se na další trénink" }
  return o
})
