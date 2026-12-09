/**
 * Content of the street scene. Everything is placed by SCREEN position + depth (sx, sy = 0–1 of the viewport,
 * d = distance from the camera in scene units), then back-projected into the 3D street. So the composition stays the
 * same on every screen size, and the mouse tilt still gives real parallax (near things move more than far ones).
 *
 * Keep the words different from the page copy (no product name / price) — the background should add, not repeat.
 */

const Hv = Math.PI / 2;

/** big type standing in the street, facing the screen, rolled/skewed like editorial type */
export type SceneWord = {
  s: string;
  sx: number; sy: number; d: number;
  /** cap height in px at 1440 px wide */
  hp: number;
  /** roll in radians (±π/2 = vertical) */
  r: number;
  /** italic skew */
  sk: number;
  /** o = faint ink, p = a bit stronger ink, y = marker yellow */
  st: 'o' | 'p' | 'y';
};

export const WORDS: SceneWord[] = [
  { s: 'TRÉNINK', sx: .045, sy: .52, d: 1600, hp: 210, r: -Hv, sk: 0, st: 'p' },
  { s: 'ULICE', sx: .25, sy: .85, d: 1000, hp: 88, r: .06, sk: -.2, st: 'o' },
  { s: 'FoM', sx: .935, sy: .42, d: 1900, hp: 230, r: Hv, sk: 0, st: 'y' },
  { s: 'POHYB', sx: .55, sy: .1, d: 3600, hp: 130, r: 0, sk: 0, st: 'o' },
  { s: 'FAMILY OF MOVE', sx: .55, sy: .205, d: 3600, hp: 30, r: 0, sk: 0, st: 'o' },
  { s: 'DROP 01', sx: .79, sy: .66, d: 1800, hp: 46, r: -.1, sk: .2, st: 'y' },
  { s: 'KLAN', sx: .8, sy: .08, d: 2800, hp: 78, r: .04, sk: -.1, st: 'p' },
  { s: '2012', sx: .74, sy: .9, d: 1200, hp: 86, r: -.08, sk: .15, st: 'o' },
  { s: 'SKOK', sx: .29, sy: .3, d: 2200, hp: 58, r: .1, sk: .2, st: 'o' },
  { s: 'PARKOUR', sx: .37, sy: .56, d: 2600, hp: 66, r: -Hv, sk: 0, st: 'o' },
  { s: 'MERCH', sx: .17, sy: .1, d: 3000, hp: 58, r: -.05, sk: 0, st: 'o' },
  { s: 'CREW', sx: .905, sy: .95, d: 900, hp: 66, r: -.15, sk: .2, st: 'y' },
];

/** small editorial things: print graphics (keys of GRAPHICS), taped notes, pencil handwriting, captions, signatures */
export type SceneItem =
  | { t: 'g'; g: string; sx: number; sy: number; d: number; px: number; rot?: number }
  | { t: 'note'; sx: number; sy: number; d: number; px: number; rot?: number; a: string; b: string }
  | { t: 'pen'; sx: number; sy: number; d: number; px: number; rot?: number; s: string; al?: number }
  | { t: 'cap'; sx: number; sy: number; d: number; px: number; rot?: number; s: string }
  | { t: 'sig'; sx: number; sy: number; d: number; px: number; rot?: number; seed: number };

export const ITEMS: SceneItem[] = [
  // graphics tied to the type
  { t: 'g', g: 'crown', sx: .06, sy: .17, d: 1500, px: 70, rot: -.2 }, { t: 'g', g: 'sparkle', sx: .88, sy: .18, d: 1800, px: 46 },
  { t: 'g', g: 'arrowY', sx: .71, sy: .6, d: 1700, px: 62, rot: .3 }, { t: 'g', g: 'circle', sx: .745, sy: .9, d: 1150, px: 150, rot: -.05 },
  { t: 'g', g: 'crownK', sx: .29, sy: .23, d: 2200, px: 54, rot: .15 }, { t: 'g', g: 'swoosh', sx: .55, sy: .25, d: 3500, px: 120 },
  { t: 'g', g: 'star', sx: .97, sy: .72, d: 1400, px: 40, rot: .2 }, { t: 'g', g: 'target', sx: .15, sy: .66, d: 1700, px: 56 },
  { t: 'g', g: 'barcode', sx: .6, sy: .97, d: 1000, px: 70 }, { t: 'g', g: 'bolt', sx: .43, sy: .2, d: 2600, px: 40, rot: -.2 },
  { t: 'g', g: 'heart', sx: .83, sy: .32, d: 2400, px: 34, rot: .2 }, { t: 'g', g: 'dots', sx: .21, sy: .43, d: 2000, px: 56 },
  { t: 'g', g: 'grid', sx: .67, sy: .4, d: 2600, px: 60 }, { t: 'g', g: 'reg', sx: .02, sy: .92, d: 1100, px: 34 },
  { t: 'g', g: 'crop', sx: .47, sy: .94, d: 1100, px: 44 }, { t: 'g', g: 'smile', sx: .96, sy: .06, d: 2400, px: 40, rot: -.2 },
  { t: 'g', g: 'ring', sx: .36, sy: .08, d: 3000, px: 40 }, { t: 'g', g: 'squig', sx: .13, sy: .78, d: 1300, px: 70, rot: -.1 },
  { t: 'g', g: 'axes', sx: .86, sy: .8, d: 1300, px: 50 }, { t: 'g', g: 'arc', sx: .32, sy: .71, d: 1800, px: 110, rot: -.08 },
  { t: 'g', g: 'crown', sx: .9, sy: .62, d: 1700, px: 44, rot: .25 }, { t: 'g', g: 'sparkle', sx: .02, sy: .3, d: 1500, px: 34 },
  { t: 'g', g: 'dashes', sx: .67, sy: .74, d: 1600, px: 60, rot: -.2 }, { t: 'g', g: 'loop', sx: .5, sy: .68, d: 2400, px: 70 },
  // taped notes
  { t: 'note', sx: .12, sy: .58, d: 1300, px: 150, rot: -.07, a: 'poznámka', b: 'tady začíná pohyb' },
  { t: 'note', sx: .87, sy: .53, d: 1500, px: 140, rot: .06, a: 'fakt', b: 'padat se učí taky' },
  { t: 'note', sx: .66, sy: .2, d: 2600, px: 130, rot: -.04, a: 'drop 01', b: 'limitka · 2026' },
  { t: 'note', sx: .94, sy: .88, d: 1000, px: 120, rot: .08, a: 'tip', b: 'míň řečí, víc pohybu' },
  // pencil handwriting (al = strength; the barely-there ones)
  { t: 'pen', sx: .2, sy: .93, d: 1000, px: 20, rot: -.06, s: 'ulice je naše hřiště' }, { t: 'pen', sx: .79, sy: .73, d: 1700, px: 17, rot: .04, s: 'skáče nejvýš →' },
  { t: 'pen', sx: .42, sy: .36, d: 2400, px: 15, rot: -.03, s: 'fit test ✓ prošlo' }, { t: 'pen', sx: .08, sy: .37, d: 1600, px: 16, rot: .05, s: 'keep moving' },
  { t: 'pen', sx: .6, sy: .6, d: 2200, px: 14, rot: -.05, s: 'od roku 2012' },
  { t: 'pen', sx: .08, sy: .73, d: 1100, px: 26, rot: -.05, s: 'tady se skáče', al: .15 }, { t: 'pen', sx: .4, sy: .985, d: 900, px: 22, rot: .02, s: 'skoč · dopadni · opakuj', al: .13 },
  { t: 'pen', sx: .74, sy: .8, d: 1000, px: 22, rot: -.07, s: 'zdi jsou naše plátno', al: .14 }, { t: 'pen', sx: .33, sy: .76, d: 1200, px: 20, rot: .05, s: 'první salto na betonu', al: .13 },
  { t: 'pen', sx: .25, sy: .6, d: 1300, px: 19, rot: .04, s: 'pohyb nás spojuje', al: .14 }, { t: 'pen', sx: .87, sy: .42, d: 1500, px: 18, rot: -.04, s: 'klan 2012 →', al: .15 },
  { t: 'pen', sx: .45, sy: .15, d: 2600, px: 16, rot: .02, s: 'keep it raw', al: .13 }, { t: 'pen', sx: .12, sy: .27, d: 1800, px: 17, rot: -.06, s: 'zkus to znova', al: .12 },
  { t: 'pen', sx: .68, sy: .33, d: 2300, px: 15, rot: .05, s: 'vrať se pro další drop', al: .13 },
  // editorial captions
  { t: 'cap', sx: .09, sy: .05, d: 2600, px: 10, s: 'FIG. 01 — MERCH' }, { t: 'cap', sx: .62, sy: .24, d: 3600, px: 10, s: 'LOT 2026 / DROP 01' },
  { t: 'cap', sx: .8, sy: .15, d: 2800, px: 10, s: 'REF. FOM/12' }, { t: 'cap', sx: .33, sy: .62, d: 2000, px: 9, s: 'TRAJECTORY 01' },
  { t: 'cap', sx: .84, sy: .97, d: 1000, px: 9, s: 'g = 9,81 m/s²' }, { t: 'cap', sx: .04, sy: .98, d: 1000, px: 9, s: 'LAYER 03 / DEPTH' },
  // signatures
  { t: 'sig', sx: .43, sy: .86, d: 1000, px: 70, rot: -.1, seed: 3 }, { t: 'sig', sx: .9, sy: .27, d: 2000, px: 56, rot: .05, seed: 8 },
  { t: 'sig', sx: .52, sy: .05, d: 3200, px: 50, rot: -.05, seed: 13 },
];

/** text written on some walls (marker) */
export const WALL_TAGS = ['FoM', '2012', 'klan', '↑', '×', '→', 'keep moving', 'pohyb', '///'];
