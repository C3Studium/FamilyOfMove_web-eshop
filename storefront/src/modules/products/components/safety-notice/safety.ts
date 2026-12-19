/**
 * Bezpečnost a identifikace výrobku — čistá rozhodnutí pro `./index.tsx`
 * (nařízení (EU) 2023/988, GPSR; právní brief C1/C2/C6, 29. 11. 2026).
 * Testy: `./safety.test.mjs`.
 */

/** Kategorie, kde se kus kotví na zeď / fasádu. */
export const WALL_MOUNTED = new Set(["plastiky-na-zeď", "domovní-čísla", "poštovní-schránky", "zvonková-tlačítka", "klasik", "retro", "plochá", "original"])
/** Kategorie nádob, ve kterých nesmí zamrznout voda. */
export const WATER_VESSELS = new Set(["pítka-a-krmítka", "květináče"])
/**
 * Zvonková tlačítka (spínač max. 48 V DC). Bezdrátové zvonky sem nepatří —
 * v té kategorii je i montážní krabička, která elektrozařízení není; BZ8-113
 * se označuje příznakem na produktu (`metadata.elektrozarizeni`).
 */
export const DOORBELL_BUTTONS = new Set(["zvonková-tlačítka", "klasik", "retro", "plochá", "original"])

export const FOOD_CLAIM = /zdravotně\s+nezávadn|nezávadn[ýáéí]\w*\s+(materi|glaz)|pro\s+styk\s+s\s+potravin/i
/* „Není určeno…" / „nevhodné…" tvrzení ruší. Hranice slova přes \p{L}: `\b`
   bez `u` nebere „í" jako písmeno (29. 11. 2026); přes konstruktor, protože
   cíl TS storefrontu příznak `u` v literálu nepovolí. Totéž v backendu
   `lib/glaze-protocols.ts`. */
const FOOD_CLAIM_NEGATED = new RegExp("(?<!\\p{L})nen[íi](?!\\p{L})[^.]*(potravin|nezávadn)|nevhodn", "iu")

type SafetyTexty = {
  "bezpecnost.kotveni": string
  "bezpecnost.mraz": string
  "bezpecnost.strepy": string
  "bezpecnost.elektro": string
}

const any = (handles: readonly string[], set: Set<string>) => handles.some((handle) => set.has(handle))

export const safetySentencesFor = (
  categoryHandles: readonly string[],
  description: string | null | undefined,
  /* Znění z administrace (Texty obchodu). Prázdná věta se do výpisu nedostane
     — tak se projeví vypínač. */
  texty: SafetyTexty,
  /** Křehký výrobek (`metadata.fragile`, stejný příznak jako u dopravy). */
  fragile = false
): { sentences: string[]; foodClaim: boolean } => {
  const sentences: string[] = []
  if (any(categoryHandles, WALL_MOUNTED)) sentences.push(texty["bezpecnost.kotveni"])
  if (any(categoryHandles, WATER_VESSELS)) sentences.push(texty["bezpecnost.mraz"])
  if (fragile) sentences.push(texty["bezpecnost.strepy"])
  if (any(categoryHandles, DOORBELL_BUTTONS)) sentences.push(texty["bezpecnost.elektro"])
  const text = description ?? ""
  const foodClaim = FOOD_CLAIM.test(text) && !FOOD_CLAIM_NEGATED.test(text)
  return { sentences: sentences.filter(Boolean), foodClaim }
}

type Metadata = Record<string, unknown> | null | undefined

const flag = (value: unknown) => value === true || value === "true"

/** Elektrozařízení se symbolem přeškrtnuté popelnice a větou o zpětném odběru (zákon č. 542/2020 Sb.). */
export const isElectricalEquipment = (categoryHandles: readonly string[], metadata: Metadata): boolean =>
  any(categoryHandles, DOORBELL_BUTTONS) || flag(metadata?.elektrozarizeni)

export type Manufacturer = { name: string; address: string; email: string; own: boolean }

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")

/**
 * Výrobce podle GPSR čl. 19: jméno, poštovní a elektronická adresa.
 * Výchozí je majitelka (výrobky dělá sama) z Právních údajů; zboží jiného výrobce
 * (bezdrátový zvonek, montážní krabička) ho má v metadatech produktu —
 * `vyrobce_nazev`, `vyrobce_adresa`, `vyrobce_email`.
 */
export const manufacturerFor = (metadata: Metadata, facts: Record<string, string | null | undefined>): Manufacturer => {
  const name = text(metadata?.vyrobce_nazev)
  if (name) {
    return { name, address: text(metadata?.vyrobce_adresa), email: text(metadata?.vyrobce_email), own: false }
  }
  return {
    name: text(facts["seller.name"]),
    address: text(facts["seller.address"]),
    email: text(facts["seller.email"]),
    own: true,
  }
}

/** Kódy výrobku (SKU variant) — bez prázdných a bez opakování. */
export const productCodesOf = (variants: Array<{ sku?: string | null } | null> | null | undefined): string[] => {
  const codes: string[] = []
  for (const variant of variants ?? []) {
    const code = text(variant?.sku)
    if (code && !codes.includes(code)) codes.push(code)
  }
  return codes
}
