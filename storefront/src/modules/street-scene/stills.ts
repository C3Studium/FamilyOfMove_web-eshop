/**
 * Scéna jako obrázek pro slabší stroje (režim `default` a `lite`).
 *
 * Kreslení ulice stojí na notebooku s i5 stovky ms práce a několik pláten
 * v paměti grafiky. Pod `high` se scéna stejně nehýbe, takže stačí předem
 * nakreslený obrázek: vypadá stejně (plná kvalita včetně šrafování), nestojí nic.
 *
 * Soubory `public/fom/street/<jméno>-<light|dark>.webp` kreslí tentýž engine:
 *
 *   pnpm run demo                 # běžící web kvůli písmům a barvám
 *   node scripts/street-stills.mjs http://localhost:4600
 *
 * Spustit znovu po změně slov, kompozice, barev tokenů nebo kreslení scény.
 * Scéna, která tu není (jiná slova, jiný seed), se kreslí na plátno jako dřív.
 */
import { ITEMS, WORDS, type SceneItem, type SceneWord } from "./sceneData"
import { ACTIVITY_ITEMS, activityWords, SCENE_WORDS } from "./words"

export type StillLook = { words?: SceneWord[]; items?: SceneItem[]; seed?: number; yellowDim?: number }

const DIM = 0.4
const SEED = 7713

export const STILLS: Record<string, StillLook> = {
  shop: { words: WORDS },
  domov: { words: SCENE_WORDS.domov },
  paticka: { words: SCENE_WORDS.domov, yellowDim: 0.55 },
  web: { words: WORDS, yellowDim: 0.7 },
  ucet: { words: SCENE_WORDS.ucet },
  nenalezeno: { words: SCENE_WORDS.nenalezeno },
  krouzky: { words: activityWords("krouzky"), items: ACTIVITY_ITEMS },
  tabory: { words: activityWords("tabory"), items: ACTIVITY_ITEMS },
  workshopy: { words: activityWords("workshopy"), items: ACTIVITY_ITEMS },
}

const id = (o: StillLook) => JSON.stringify([o.words ?? WORDS, o.items ?? ITEMS, o.seed ?? SEED, o.yellowDim ?? DIM])
let ids: Map<string, string> | null = null

/** Jméno obrázku pro tuhle scénu, nebo `null` (kreslit na plátno). */
export function stillFor(look: StillLook): string | null {
  ids ??= new Map(Object.entries(STILLS).map(([name, o]) => [id(o), name]))
  return ids.get(id(look)) ?? null
}

/** Zvýšit po přegenerování: obrázky se v prohlížeči drží dlouho. */
const VERSION = 1
export const stillUrl = (name: string, tone: "light" | "dark") => `/fom/street/${name}-${tone}.webp?v=${VERSION}`
