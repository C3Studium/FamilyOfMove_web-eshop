/**
 * FoM street scene — the background of the product page.
 *
 * One <canvas> fixed to the viewport, behind the page (z-index −1, the page body must be transparent).
 * A small hand-written 3D renderer (perspective camera, painter's order) draws a street in pen:
 *   · walls, blocks, ledges, pillars, rails, steps, ramps — random but seeded, wobbly overshooting pen lines,
 *     every visible face hatched ("vyšrafované"), a whisper of paper fill, yellow marker tops
 *   · chalk / paint marks on the ground (stripes, landing target, manhole, cracks, kerb paint)
 *   · big type standing in the street, facing the screen (sceneData WORDS), drawn letter by letter with the local
 *     perspective so it foreshortens for real
 *   · editorial bits (print graphics, taped notes, pencil handwriting, captions, signatures)
 * Life, all quiet: pen doodles that draw themselves onto the ground / walls and fade, a highlighter sweeping a word,
 * a yellow pen re-tracing an edge, short glitches on words and pieces, a rare line shift.
 *
 * The camera never travels: the scene sits still and the mouse only shifts it a touch (CSS transform).
 * The still part is rendered into an offscreen cache once (resize / theme / fonts / setScene); effects
 * play at 24 fps on the shared clock (motion/ticker) and the loop sleeps between them, so idle cost is zero.
 * The whole canvas is drawn at low opacity (`opacity` option) — it's a background, not the main thing.
 *
 * Port z prototypu fom-product-page (src/street-scene/engine.ts) — kreslení 1:1, upravené jen:
 *   · barvy z tokenů FoM (`--fom-ink`, `--fom-paper`, `--fom-ball`), převod přes canvas (rgb() i hex),
 *   · písma webu (Anton, Permanent Marker, DM Sans),
 *   · rozměr z plátna samotného (CSS `100lvh`), ne z `innerHeight` — lišta Safari ho nemění,
 *   · smyčka jen když je stránka vidět, nejvýš `fps` snímků/s (výchozí 30),
 *   · `still`: jeden statický snímek, žádný život (reduced-motion, slabé zařízení) — překreslí se
 *     jen při změně velikosti / motivu / písma.
 */
import { follow, tick } from '@/motion/ticker';
import { getTier } from '@/motion/tier';

import { GRAPHICS } from './graphics';
import { ITEMS, WALL_TAGS, WORDS, type SceneItem, type SceneWord } from './sceneData';

export type StreetSceneOptions = {
  /** jen statický snímek — bez čmáranic, záblesků a náklonu myší */
  still?: boolean;
  /** strop snímků za vteřinu pro živé efekty (výchozí 30) */
  fps?: number;
  /** canvas opacity per theme (default light .295, dark .315) */
  opacity?: { light: number; dark: number };
  /** layout seed of the street furniture (default 7713) */
  seed?: number;
  /** 'lite' = lower resolution, no hatching / doodles (old devices) */
  quality?: 'full' | 'lite';
  words?: SceneWord[];
  items?: SceneItem[];
  /** how much yellow is mixed toward the paper colour, 0–1 (default .4 → yellow at 60 %) */
  yellowDim?: number;
  /**
   * Kolik „života" (čmáranice, zvýraznění, glitche): 1 = prototyp, 0.5 = poloviční četnost,
   * 0 = nic se samo nespouští (scéna se jen naklání). Pozadí pod obsahem má být klidné.
   */
  life?: number;
  /**
   * Poslední slovo před spuštěním efektu (hierarchie glitchů webu, motion/glitch):
   * `false` = tentokrát ne. Bez brány se spouští podle `life`.
   */
  gate?: (kind: 'glitch' | 'fx' | 'doodle') => boolean;
  /**
   * `background` (default) = the page's backdrop. `modal` = a scene in an overlay (O nás):
   * while any modal scene lives, every background scene is paused — one scene draws at a time.
   */
  role?: 'background' | 'modal';
  /** hotová scéna je na plátně (po prvním nakreslení a po každém překreslení) */
  onDrawn?: () => void;
};

export type StreetSceneHandle = ReturnType<typeof createStreetScene>;

/* Registry: a modal scene pauses the backdrop under it. */
const BG = new Set<{ suspend(v: boolean): void }>();
const MODAL = new Set<object>();

type V3 = [number, number, number];
type V2 = [number, number];

type Piece = {
  t: 'b' | 'r'; x: number; z: number; a: number; w: number; h: number; d: number; base: number;
  ca: number; sa: number; top?: boolean; c?: string | 0; fg?: boolean; faint?: boolean;
  // per frame
  ze: number; xr: number; op: number; i: number;
};
type Word = SceneWord & { x: number; y: number; z: number; h: number; ze: number; xr: number; fog: number; cw: number[]; tw: number; txt: true };
type Item = SceneItem & { P?: V3; sw?: number };
type Glitch = { du: number; dv: number; col: string; a: number; drop: number; seed: number; slice?: number };
type Dood = { st: V2[][]; O: V3; U: V3; V: V3; sz: number; t0: number; yel: boolean; seed: number };
type FX =
  | { k: 'tg'; o: Word; t0: number; dur: number; seed: number }
  | { k: 'sg'; o: Piece; t0: number; dur: number; seed: number }
  | { k: 'hl'; o: Word; t0: number; dur: number }
  | { k: 'tr'; o: Piece; e: number; t0: number; dur: number }
  | { k: 'gl'; t0: number; dur: number; y: number; h: number; dx: number };

const rng = (seed: number) => { let s = seed >>> 0 || 1; return () => { s = (s * 16807) % 2147483647; return s / 2147483647; }; };
const hsh = (n: number) => { n = Math.sin(n * 12.9898) * 43758.5453; return n - Math.floor(n); };
const REF = 100, FONT = 'Anton, Impact, sans-serif', MARKER = "'Permanent Marker', cursive", BODY = "'DM Sans', sans-serif";

export function createStreetScene(cv: HTMLCanvasElement, opts: StreetSceneOptions = {}) {
  const OPA = opts.opacity ?? { light: .295, dark: .315 };
  const lite = opts.quality === 'lite';
  let still = !!opts.still;
  // rozměr plátna z CSS (100 % × 100lvh), ne z innerHeight
  const vw = () => cv.clientWidth || document.documentElement.clientWidth;
  const vh = () => cv.clientHeight || document.documentElement.clientHeight;
  const yDim = opts.yellowDim ?? .4;
  // pozadí je podklad: výchozí život 0,6 prototypu, mimo silný stroj ještě o 40 % méně
  const life = Math.max(0, opts.life ?? .6) * (getTier() === 'high' ? 1 : .6);
  const span = (ms: number) => (life > 0 ? ms / life : Infinity);
  const gate = opts.gate ?? (() => true);
  /** nejvýš tolik čmáranic naráz (pravidlo webu: max. 2 na obrazovku) */
  const MAX_DOOD = 2;
  const g0 = cv.getContext('2d')!;
  let g: CanvasRenderingContext2D = g0;
  /* Cached still scene. Two sheets: the one on screen (SH) and the one being drawn (ALT).
   * Drawing the street takes 60 ms on a desktop and 300 ms on an i5 laptop — done in one go it
   * froze the scroll — so it is always drawn in short slices between frames and swapped in when
   * finished; until then the previous picture stays. When the wrapper switches tone (data-tone,
   * home page chapters), ALT holds the same street in the other tone, drawn ahead. */
  type Sheet = { cv: HTMLCanvasElement; g: CanvasRenderingContext2D; key: string };
  const sheet = (): Sheet => { const c = document.createElement('canvas'); return { cv: c, g: c.getContext('2d')!, key: '' }; };
  let SH = sheet(), ALT: Sheet | null = null;

  /* ── street furniture (seeded) ── */
  let rr = rng(opts.seed ?? 7713);
  const rand = (a: number, b: number) => a + rr() * (b - a), pick = <T,>(a: T[]) => a[(rr() * a.length) | 0];
  const L = 4600, NEAR = 200, OB: Piece[] = [];
  const add = (o: Partial<Piece> & Pick<Piece, 't' | 'x' | 'z' | 'w' | 'h' | 'd'>) => {
    const a = o.a ?? 0;
    OB.push({ base: 0, ...o, a, ca: Math.cos(a), sa: Math.sin(a), ze: 0, xr: 0, op: 0, i: 0 } as Piece);
  };
  let seedNow = opts.seed ?? 7713;
  const build = (seed: number) => {
  rr = rng(seed); OB.length = 0;
  for (let i = 0; i < 32; i++) {
    const z = -rand(150, L * .72), x = rr() < .82 ? (rr() < .5 ? -1 : 1) * rand(380, 1550) : rand(-300, 300), a = rr() < .45 ? 0 : rand(-.6, .6), t = rr();
    if (t < .2) add({ t: 'b', x, z, a, w: rand(260, 700), h: rand(170, 440), d: rand(16, 30), c: rr() < .35 ? pick(WALL_TAGS) : 0, top: rr() < .3 });   // big wall
    else if (t < .38) add({ t: 'b', x, z, a, w: rand(70, 230), h: rand(40, 170), d: rand(60, 220), top: rr() < .7 });                                  // block
    else if (t < .5) add({ t: 'b', x, z, a, w: rand(320, 760), h: rand(28, 70), d: rand(28, 56), top: rr() < .6 });                                    // ledge
    else if (t < .6) add({ t: 'b', x, z, a, w: rand(26, 60), h: rand(200, 520), d: rand(26, 60) });                                                   // pillar
    else if (t < .72) { const w = rand(200, 420), hh = rand(60, 130); add({ t: 'b', x, z, a, w, h: 7, d: 7, base: hh, top: true });                  // rail on posts
      [-1, 1].forEach((sd) => add({ t: 'b', x: x + Math.cos(a) * sd * (w / 2 - 8), z: z + Math.sin(a) * sd * (w / 2 - 8), a, w: 7, h: hh, d: 7 })); }
    else if (t < .84) { const n = 2 + ((rr() * 3) | 0), sw = rand(120, 240), sd = rand(50, 80), sh = rand(30, 50);                                       // steps
      for (let j = 0; j < n; j++) add({ t: 'b', x: x - Math.sin(a) * j * sd, z: z - Math.cos(a) * j * sd, a, w: sw, h: sh * (j + 1), d: sd, top: true }); }
    else add({ t: 'r', x, z, a, w: rand(180, 360), h: rand(70, 170), d: rand(100, 200) });                                                          // ramp
  }
  for (let i = 0; i < 22; i++) {
    const z = -rand(250, L * .45), x = (rr() < .5 ? -1 : 1) * rand(250, 1900), a = rand(-.9, .9), t = rr();
    if (t < .35) add({ t: 'b', x, z, a, w: rand(90, 260), h: rand(30, 90), d: rand(10, 18) });
    else if (t < .6) add({ t: 'b', x, z, a, w: rand(30, 70), h: rand(25, 60), d: rand(30, 70), top: rr() < .4 });
    else if (t < .8) add({ t: 'b', x, z, a, w: rand(160, 420), h: rand(10, 22), d: rand(16, 30) });
    else add({ t: 'b', x, z, a, w: rand(8, 14), h: rand(70, 150), d: rand(8, 14) });
  }
  // close to the camera, toward the side margins
  ([[-330, -80, .45, 170, 22, 28], [330, -60, -.5, 150, 22, 30], [640, -600, -.6, 200, 130, 14], [430, -160, -.4, 130, 90, 110], [560, 110, -.9, 56, 40, 56], [380, 300, -.6, 110, 24, 30],
    [-200, 230, .35, 200, 150, 10], [200, 210, -.4, 180, 110, 12], [-150, 330, 1.2, 50, 40, 50], [180, 340, -1.1, 70, 30, 34], [-420, -260, .5, 110, 80, 110], [470, -300, -.7, 80, 150, 80]] as const)
    .forEach(([x, z, a, w, h, d], i) => add({ t: 'b', x, z, a, w, h, d, fg: true, top: i % 3 === 0 }));
  // bigger, barely-there hatched shapes in the bottom corners (placed by screen x at start)
  {
    const iw = vw(), ih = vh();
    const k0 = Math.max(.75, Math.min(1.2, iw / 1250)), F0 = Math.max(ih, iw * .6) * 1.05;
    const at = (sx: number, z: number) => (sx - .5) * iw * (520 * k0 - z * k0) / F0 / k0;
    add({ t: 'b', x: at(.1, 60), z: 60, a: .45, w: 150, h: 60, d: 90, fg: true, faint: true });
    add({ t: 'b', x: at(.9, 70), z: 70, a: -.55, w: 120, h: 70, d: 90, fg: true, faint: true });
    add({ t: 'r', x: at(.24, 140), z: 140, a: .9, w: 90, h: 30, d: 70, fg: true, faint: true });
    add({ t: 'b', x: at(.77, 150), z: 150, a: -.2, w: 120, h: 24, d: 40, fg: true, faint: true });
  }
  };
  build(seedNow);

  /* ── marks on the ground ── */
  const GM: { pts: V2[]; c: 'i' | 'y'; w: number }[] = [];
  {
    const R2 = rng(99), rr2 = (a: number, b: number) => a + R2() * (b - a);
    const lineM = (pts: V2[], c: 'i' | 'y' = 'i', w = 1) => GM.push({ pts, c, w });
    const circ = (cx: number, cz: number, r: number, c: 'i' | 'y' = 'i') => lineM(Array.from({ length: 34 }, (_, i): V2 => { const a = i / 32 * 6.4; return [cx + Math.cos(a) * r * (1 + Math.sin(i * 2.1) * .02), cz + Math.sin(a) * r]; }), c);
    for (let i = 0; i < 3; i++) lineM([[-430 + i * 36, 330], [-230 + i * 36, -260]], 'i', 1.1);               // painted stripes
    circ(-290, 40, 80, 'y'); circ(-290, 40, 36); lineM([[-370, 40], [-210, 40]]); lineM([[-290, -40], [-290, 120]]); // landing target
    circ(-80, 260, 52); circ(-80, 260, 45); for (let i = -3; i <= 3; i++) lineM([[-122, 260 + i * 12], [-38, 260 + i * 12]], 'i', .6); // manhole
    lineM([[190, 300], [330, 150], [300, 170]], 'i', 1.3); lineM([[330, 150], [312, 182]], 'i', 1.3);          // chalk arrow
    for (let i = 0; i < 5; i++) lineM([[-420 + i * 14, -320], [-425 + i * 14, -270]], 'i', 1.2); lineM([[-432, -282], [-352, -308]], 'i', 1.2); // tally
    for (let n = 0; n < 10; n++) { let x = rr2(-620, 620), z = rr2(-700, 320); const pts: V2[] = [[x, z]]; for (let j = 0; j < 5; j++) { x += rr2(-28, 28); z += rr2(-50, 8); pts.push([x, z]); } lineM(pts, 'i', .7); } // cracks
    lineM([[-1100, -260], [-640, -300], [-260, -330]], 'y', 1.6);                                              // kerb paint
    lineM([[470, 330], [700, -320]], 'y', 1.6); lineM([[520, 340], [750, -310]], 'y', .9);
    lineM([[60, 380], [150, 300]]); lineM([[80, 400], [170, 318]]);                                           // skid marks
    lineM([[-120, -520], [120, -560], [110, -540]], 'i', 1); lineM([[120, -560], [96, -574]], 'i', 1);
  }

  /* ── theme colours ── */
  let INK = '#111', BALL = '#FFC400', PAPER = '#EFEBE4', DARK = false;
  // tokeny webu bývají `rgb(239 235 228)` — canvas je převede na #rrggbb
  const norm = (c: string, fb: string) => { if (!c) return fb; g0.fillStyle = fb; g0.fillStyle = c; return String(g0.fillStyle); };
  const hex = (c: string) => { const m = c.replace('#', ''); const f = m.length === 3 ? m.split('').map((x) => x + x).join('') : m; return [0, 2, 4].map((i) => parseInt(f.substr(i, 2), 16)); };
  const tok = (cs: CSSStyleDeclaration, name: string) => cs.getPropertyValue(`--fom-${name}`).trim() || cs.getPropertyValue(`--${name}`).trim();
  /** Tón obalu (`data-tone="dark"` — tmavá kapitola na úvodu) přepíná tokeny jako tmavý vzhled. */
  const toneEl = cv.parentElement?.closest<HTMLElement>('[data-tone]') ?? null;
  const isDark = () => document.documentElement.dataset.theme === 'dark' || toneEl?.dataset.tone === 'dark';
  const readColors = (from: Element) => {
    const cs = getComputedStyle(from);
    INK = norm(tok(cs, 'ink'), '#111111'); PAPER = norm(tok(cs, 'paper'), '#EFEBE4');
    const raw = norm(tok(cs, 'ball'), '#FFC400');
    const a = hex(raw), b = hex(PAPER);   // yellow mixed toward the paper → quieter marker
    BALL = a.every((n) => !isNaN(n)) && b.every((n) => !isNaN(n)) ? `rgb(${a.map((v, i) => Math.round(v * (1 - yDim) + b[i] * yDim)).join(',')})` : raw;
  };
  const readTheme = () => {
    readColors(cv); DARK = isDark();
    cv.style.opacity = String(document.documentElement.dataset.theme === 'dark' ? OPA.dark : OPA.light);
  };
  readTheme();

  /* ── camera ── */
  let k = 1, W = 0, H = 0, dpr = 1;
  /** vrací true, když se rozměr opravdu změnil (resize na telefonu chodí i při posunu lišty) */
  const size = () => {
    // resolution: the backdrop is soft at 30 % opacity — 1.5× only on the high tier
    const d = Math.min(lite ? 1 : getTier() === 'high' ? 1.5 : 1.25, devicePixelRatio || 1), w = vw(), h = vh();
    if (w === W && h === H && d === dpr && cv.width) return false;
    dpr = d; W = w; H = h; cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); k = Math.max(.75, Math.min(1.2, W / 1250));
    return true;
  };
  size();
  // the camera itself never turns (tilt = CSS transform of the canvas, see the loop)
  const pitch = .24; let F = 900, ca = 1, sa = 0, cb = 1, sb = 0;
  const camZ = 520, eye = 240, camX = 0;
  const cam = (X: number, Y: number, Z: number): V3 => { const dx = X - camX, dy = Y + eye * k, dz = Z - camZ; const x1 = dx * ca - dz * sa, z1 = dx * sa + dz * ca; return [x1, dy * cb + z1 * sb, -(-dy * sb + z1 * cb)]; };
  const pj = (c: V3): V2 => [W / 2 + F * c[0] / c[2], H * .4 + F * c[1] / c[2]];
  const seg = (A: V3, B: V3): [V2, V2] | null => {
    let a = cam(...A), b = cam(...B); const n = 24; if (a[2] < n && b[2] < n) return null;
    if (a[2] < n) { const t = (n - a[2]) / (b[2] - a[2]); a = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, n]; }
    else if (b[2] < n) { const t = (n - b[2]) / (a[2] - b[2]); b = [b[0] + (a[0] - b[0]) * t, b[1] + (a[1] - b[1]) * t, n]; }
    return [pj(a), pj(b)];
  };
  const poly = (pts: V3[]) => { const c = pts.map((p) => cam(...p)); if (c.some((p) => p[2] < 24)) return false; g.beginPath(); c.forEach((p, i) => { const s = pj(p); if (i) g.lineTo(s[0], s[1]); else g.moveTo(s[0], s[1]); }); g.closePath(); return true; };
  const wrapZ = (z: number) => { const Lk = L * k, t = (((z * k - NEAR) % Lk) + Lk) % Lk; return t - Lk + NEAR; };
  const update = () => OB.forEach((o) => { o.ze = wrapZ(o.z); o.xr = o.x * k; const dpt = camZ - o.ze; o.op = o.fg ? 1 : Math.max(0, Math.min(1, (dpt - 750) / 400, (L * k * .6 - dpt) / 800)); });
  const L2W = (o: Piece, lx: number, lz: number): V2 => [o.xr + lx * o.ca - lz * o.sa, o.ze + lx * o.sa + lz * o.ca];
  const dims = (o: Piece) => ({ hw: o.w * k / 2, hd: o.d * k / 2, y0: -(o.base + o.h) * k, y1: -o.base * k });

  /* ── pen ── */
  function penLine(ax: number, ay: number, bx: number, by: number, seed: number, amp: number) {
    const dx = bx - ax, dy = by - ay, l = Math.hypot(dx, dy) || 1, nx = -dy / l, ny = dx / l, n = Math.max(2, Math.min(9, (l / 38) | 0));
    g.moveTo(ax, ay); let px = ax, py = ay;
    for (let i = 1; i <= n; i++) {
      const t = i / n, w = (hsh(seed + i * 1.7) - .5) * 2 * amp * Math.sin(Math.PI * t + .3), x = ax + dx * t + nx * w, y = ay + dy * t + ny * w;
      g.quadraticCurveTo(px + (x - px) * .5 + nx * w * .4, py + (y - py) * .5 + ny * w * .4, x, y); px = x; py = y;
    }
  }
  /** pen edge: starts a bit early, ends a bit late, plus a quicker lighter second pass */
  function sk(A: V3, B: V3, seed: number, lw: number) {
    const s2 = seg(A, B); if (!s2) return;
    const [a, b] = s2, dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, ux = dx / l, uy = dy / l;
    const o1 = 3 + hsh(seed) * 7, o2 = 3 + hsh(seed + 1) * 7, s1 = -2 + hsh(seed + 5) * 3, amp = Math.min(2.2, .6 + l * .006);
    g.lineWidth = lw * .85; g.beginPath(); penLine(a[0] - ux * o1, a[1] - uy * o1, b[0] + ux * o2, b[1] + uy * o2, seed, amp); g.stroke();
    if (l > 26) {
      const k2 = (hsh(seed + 3) - .5) * 2.4, t0 = hsh(seed + 7) * .12, t1 = 1 - hsh(seed + 8) * .18, ga = g.globalAlpha;
      g.globalAlpha = ga * .5; g.lineWidth = lw * .6; g.beginPath();
      penLine(a[0] + dx * t0 + uy * k2 - ux * s1, a[1] + dy * t0 - ux * k2 - uy * s1, a[0] + dx * t1 - uy * k2 * .6, a[1] + dy * t1 + ux * k2 * .6, seed + 11, amp * 1.3);
      g.stroke(); g.globalAlpha = ga;
    }
  }
  /** pen hatching clipped to a face; sl = slant, dn = spacing in px */
  function hatch(face: V3[], seed: number, al: number, lw: number, sl = .32, dn = 9) {
    const c = face.map((p) => cam(...p)); if (c.some((p) => p[2] < 40)) return; const P = c.map(pj);
    g.save(); g.beginPath(); P.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.closePath(); g.clip();
    const [t0, t1, b1, b0] = P, len = Math.hypot(t1[0] - t0[0], t1[1] - t0[1]), n = Math.max(3, Math.min(30, (len / dn) | 0));
    g.globalAlpha = .15 * al; g.strokeStyle = INK; g.lineWidth = Math.max(.5, lw * .5); g.beginPath();
    for (let i = -3; i <= n + 3; i++) {
      const u = i / n, v = u + sl;
      penLine(t0[0] + (t1[0] - t0[0]) * v, t0[1] + (t1[1] - t0[1]) * v, b0[0] + (b1[0] - b0[0]) * u, b0[1] + (b1[1] - b0[1]) * u, seed + i * 3, 1.1);
    }
    g.stroke(); g.restore();
  }
  const fogOf = (o: Piece) => Math.max(0, Math.min(1, 1 - (camZ - o.ze - 700) / 2600));
  const lwOf = (o: Piece) => Math.max(.75, Math.min(1.7, F * 1.25 / (camZ - o.ze)));
  const faceFill = (pts: V3[], shade: number, al: number, yellow: boolean) => {
    if (!poly(pts)) return;
    g.globalAlpha = al * .5; g.fillStyle = PAPER; g.fill(); g.globalAlpha = al * (.035 + shade * .9); g.fillStyle = INK; g.fill();
    if (yellow) { g.globalAlpha = al * .08; g.fillStyle = BALL; g.fill(); }
  };
  const alphaOf = (o: Piece) => o.op * fogOf(o) * (o.faint ? .45 : o.fg ? .7 : 1);

  function drawShadow(o: Piece) {
    if (lite || o.base) return;
    const { hw, hd } = dims(o), e = Math.min(14 * k, Math.min(hw, hd) * .6);
    const sh = ([[-hw - e, -hd - e], [hw + e * 2.4, -hd - e], [hw + e * 2.4, hd + e], [-hw - e, hd + e]] as V2[]).map(([a, b]): V3 => { const [x, z] = L2W(o, a, b); return [x, 0, z]; });
    if (poly(sh)) { g.fillStyle = INK; g.globalAlpha = (o.fg ? .015 : .03) * o.op * fogOf(o); g.fill(); }
  }
  function drawBox(o: Piece, idx: number) {
    const { hw, hd, y0, y1 } = dims(o), al = alphaOf(o); if (al <= .01) return;
    const lw = lwOf(o), C: V3 = [0, -eye * k, camZ];
    const q = ([[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]] as V2[]).map(([a, b]) => L2W(o, a, b));
    const T = q.map(([x, z]): V3 => [x, y0, z]), Bt = q.map(([x, z]): V3 => [x, y1, z]);
    const LN = ([[0, -1], [1, 0], [0, 1], [-1, 0]] as V2[]).map(([x, z]): V3 => [x * o.ca - z * o.sa, 0, x * o.sa + z * o.ca]);
    const vis: number[] = [];
    for (let i = 0; i < 4; i++) { const j = (i + 1) % 4, n = LN[i], cx = (q[i][0] + q[j][0]) / 2, cz = (q[i][1] + q[j][1]) / 2; if (n[0] * (C[0] - cx) + n[2] * (C[2] - cz) > 0) vis.push(i); }
    const topVis = C[1] < y0;
    vis.forEach((i) => { const j = (i + 1) % 4, n = LN[i]; faceFill([T[i], T[j], Bt[j], Bt[i]], .03 + Math.max(0, n[0]) * .05 + Math.max(0, -n[2]) * .02, al * .94, false); });
    if (topVis) faceFill(T, 0, al * .94, !!o.top);
    if (!lite) {
      vis.forEach((i) => { const j = (i + 1) % 4, shaded = LN[i][0] > .2; hatch([T[i], T[j], Bt[j], Bt[i]], idx * 7 + i, al * (shaded ? 1 : .7), lw, shaded ? .32 : -.4, shaded ? 6 : 11); });
      if (topVis && o.w * o.d > 1800) { hatch(T, idx * 5 + 40, al * .6, lw, .5, 12); hatch([T[1], T[2], T[3], T[0]], idx * 5 + 41, al * .45, lw, -.5, 14); }
    }
    g.strokeStyle = INK; g.globalAlpha = .24 * al; g.lineCap = 'round';
    const done = new Set<string>(), ed = (A: V3, B: V3, key: string, c: number) => { if (done.has(key)) return; done.add(key); sk(A, B, idx * 31 + key.length * 7 + c, lw); };
    vis.forEach((i) => { const j = (i + 1) % 4; ed(T[i], Bt[i], 'v' + i, i); ed(T[j], Bt[j], 'v' + j, j); ed(Bt[i], Bt[j], 'b' + i, i + 4); if (!topVis) ed(T[i], T[j], 't' + i, i + 8); });
    if (topVis) { g.strokeStyle = o.top ? BALL : INK; g.globalAlpha = (o.top ? .4 : .22) * al; for (let i = 0; i < 4; i++) sk(T[i], T[(i + 1) % 4], idx * 31 + i + 12, lw * (o.top ? 1.15 : 1)); }
    g.lineCap = 'butt';
    if (o.c && vis.length) {   // marker tag on the wall
      const i = vis[0], j = (i + 1) % 4, p = cam(q[i][0] * .7 + q[j][0] * .3, y0 + o.h * k * .42, q[i][1] * .7 + q[j][1] * .3);
      if (p[2] > 40) { const s = pj(p); g.save(); g.globalAlpha = .4 * al; g.fillStyle = INK; g.font = `${Math.min(80, F * o.h * k * .2 / p[2]).toFixed(0)}px ${MARKER}`; g.translate(s[0], s[1]); g.rotate(-.08); g.fillText(o.c, 0, 0); g.restore(); }
    }
  }
  function drawRamp(o: Piece, idx: number) {
    const { hw, hd, y0 } = dims(o), al = alphaOf(o); if (al <= .01) return;
    const lw = lwOf(o), P = (lx: number, y: number, lz: number): V3 => { const [x, z] = L2W(o, lx, lz); return [x, y, z]; };
    const bl = P(-hw, 0, -hd), br = P(hw, 0, -hd), bl2 = P(-hw, 0, hd), br2 = P(hw, 0, hd), t1 = P(hw, y0, -hd), t2 = P(hw, y0, hd);
    faceFill([bl, br, t1], .04, al * .94, false); faceFill([bl2, br2, t2], .04, al * .94, false); faceFill([br, br2, t2, t1], .07, al * .94, false); faceFill([bl, t1, t2, bl2], 0, al * .94, true);
    if (!lite) { hatch([t1, t2, br2, br], idx * 3 + 60, al, lw, .3, 6); hatch([bl, t1, t2, bl2], idx * 3 + 61, al * .5, lw, -.5, 12); }
    g.strokeStyle = INK; g.globalAlpha = .24 * al; g.lineCap = 'round';
    ([[bl, br], [br, br2], [br, t1], [br2, t2], [bl2, br2]] as [V3, V3][]).forEach(([a, b], i) => sk(a, b, idx * 31 + i, lw));
    g.strokeStyle = BALL; g.globalAlpha = .95 * al;
    ([[bl, t1], [bl2, t2], [t1, t2], [bl, bl2]] as [V3, V3][]).forEach(([a, b], i) => sk(a, b, idx * 31 + i + 9, lw * 1.15));
    g.globalAlpha = .3 * al; g.strokeStyle = INK;
    for (let i = 1; i < 6; i++) { const u = i / 6; sk(P(-hw + 2 * hw * u, y0 * u, -hd), P(-hw + 2 * hw * u, y0 * u, hd), idx * 31 + i + 20, lw * .6); }
    g.lineCap = 'butt';
  }
  function drawGround() {
    GM.forEach((m, mi) => {
      const P = m.pts.map(([x, z]) => cam(x * k, -.5, z * k));
      g.strokeStyle = m.c === 'y' ? BALL : INK; g.globalAlpha = m.c === 'y' ? .3 : .13; g.lineWidth = (m.c === 'y' ? 2 : 1) * m.w; g.beginPath();
      for (let i = 1; i < P.length; i++) { if (P[i - 1][2] < 40 || P[i][2] < 40) continue; const a = pj(P[i - 1]), b = pj(P[i]); penLine(a[0], a[1], b[0], b[1], mi * 13 + i, Math.min(1.6, .5 + Math.hypot(b[0] - a[0], b[1] - a[1]) * .006)); }
      g.stroke();
    });
  }

  /* ── screen position + depth → world point (inverse of the resting camera) ── */
  const fromScreen = (sx: number, sy: number, d: number): V3 => {
    const p0 = .24, c0 = Math.cos(p0), s0 = Math.sin(p0), F0 = Math.max(H, W * .6) * 1.05;
    const Xc = (sx * W - W / 2) * d / F0, Yc = (sy * H - H * .4) * d / F0, dy = Yc * c0 + d * s0, dz = Yc * s0 - d * c0;
    return [Xc, dy - eye * k, dz + camZ];
  };
  const sw = () => Math.min(1.25, Math.max(.8, W / 1440));

  /* ── big type ── */
  const mkWords = (list: SceneWord[]): Word[] => list.map((w) => ({ ...w, x: 0, y: 0, z: 0, h: 100, ze: 0, xr: 0, fog: 1, cw: [], tw: 0, txt: true as const }));
  let TX: Word[] = mkWords(opts.words ?? WORDS);
  const measure = () => { g0.font = `${REF}px ${FONT}`; TX.forEach((o) => { o.cw = Array.from(o.s).map((c) => g0.measureText(c).width); o.tw = o.cw.reduce((a, b) => a + b, 0) + (o.s.length - 1) * REF * .04; }); };
  let placedKey = '';
  const place = () => {
    const key = W + 'x' + H; if (placedKey === key) return; placedKey = key;
    const F0 = Math.max(H, W * .6) * 1.05, s = sw();
    TX.forEach((o) => { const [x, y, z] = fromScreen(o.sx, o.sy, o.d); o.x = x / k; o.y = -y / k; o.z = z / k; o.h = o.hp * .72 * s * o.d / (.73 * k * F0); });
    IT.forEach((o) => { o.P = fromScreen(o.sx, o.sy, o.d); o.sw = s; });
  };
  const axes = (o: Word): [V3, V3] => {
    const cr = Math.cos(o.r), sr = Math.sin(o.r), U0: V3 = [1, 0, 0], V0: V3 = [0, -1, 0];
    const U = U0.map((u, i) => u * cr + V0[i] * sr) as V3, V = U0.map((u, i) => -u * sr + V0[i] * cr) as V3;
    return [U, V.map((v, i) => v + U[i] * o.sk) as V3];
  };
  const wordFrame = (o: Word) => {
    const [U, V] = axes(o), sc = o.h * k / REF, tw = o.tw * sc, C: V3 = [o.xr, -o.y * k, o.ze];
    return { O: C.map((c, d) => c - U[d] * tw / 2 - V[d] * o.h * k * .36) as V3, U, V, tw, hh: REF * .73 * sc };
  };
  function drawText(o: Word, G?: Glitch) {
    const al = Math.max(.22, o.fog);
    const { O, U, V } = wordFrame(o), sc = o.h * k / REF;
    if (G) { const du = G.du * o.h * k, dv = G.dv * o.h * k; for (let d = 0; d < 3; d++) O[d] += U[d] * du + V[d] * dv; }
    g.font = `${REF}px ${FONT}`; g.textBaseline = 'alphabetic';
    let u = 0; const e = 8;
    for (let i = 0; i < o.cw.length; i++) {
      const w = o.cw[i] * sc, um = u + w / 2, hm = REF * .36 * sc;
      const P: V3 = [O[0] + U[0] * um + V[0] * hm, O[1] + U[1] * um + V[1] * hm, O[2] + U[2] * um + V[2] * hm], c0 = cam(...P);
      u += w + REF * .04 * sc;
      if (c0[2] < 60) continue;
      // local affine of the perspective at the letter → real foreshortening without a 3D text engine
      const c1 = cam(P[0] + U[0] * e, P[1] + U[1] * e, P[2] + U[2] * e), c2 = cam(P[0] + V[0] * e, P[1] + V[1] * e, P[2] + V[2] * e);
      const p0 = pj(c0), p1 = pj(c1), p2 = pj(c2);
      const ax = (p1[0] - p0[0]) / e * sc, ay = (p1[1] - p0[1]) / e * sc, bx = -(p2[0] - p0[0]) / e * sc, by = -(p2[1] - p0[1]) / e * sc;
      g.setTransform(dpr * ax, dpr * ay, dpr * bx, dpr * by, dpr * p0[0], dpr * p0[1]);
      const ch = Array.from(o.s)[i], x0 = -o.cw[i] / 2; g.translate(0, REF * .36);
      if (G) {
        if (hsh(i * 7 + G.seed) < G.drop) continue;
        g.globalAlpha = al * G.a; g.fillStyle = G.col;
        if (G.slice) { const y0 = -REF * (.15 + hsh(i + G.seed) * .5), hh = REF * (.08 + hsh(i * 3 + G.seed) * .14); g.save(); g.beginPath(); g.rect(x0 - 20, y0, o.cw[i] + 40, hh); g.clip(); g.fillText(ch, x0 + G.slice * REF, 0); g.restore(); }
        else g.fillText(ch, x0, 0);
      } else {
        if (o.st === 'y') { g.globalAlpha = al * .4; g.fillStyle = BALL; } else { g.globalAlpha = al * (o.st === 'p' ? .14 : .095); g.fillStyle = INK; }
        g.fillText(ch, x0, 0);
      }
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /* ── editorial items ── */
  const IT: Item[] = (opts.items ?? ITEMS).map((o) => ({ ...o }));
  type Graphics = Record<string, { im: HTMLImageElement; w: number; h: number; yel: boolean }>;
  let GIMG: Graphics = {};
  /** drawings by colour — switching the tone back and forth must not decode them again */
  const gimgs = new Map<string, Graphics>();
  const loading = new Set<string>();
  /** one redraw once the whole set is decoded, not one per picture (a dozen full redraws at load) */
  function buildGraphics() {
    const key = INK + BALL, have = gimgs.get(key); if (have) { GIMG = have; return; }
    if (gimgs.size > 3) gimgs.clear();
    gimgs.set(key, (GIMG = {}));
    let left = 0;
    const one = () => {
      if (--left || dead) return; loading.delete(key);
      if (INK + BALL === key) { need = true; sneed = true; wake(); } else prepareOther();
    };
    loading.add(key);
    const used = new Set(IT.filter((o): o is Extract<SceneItem, { t: 'g' }> => o.t === 'g').map((o) => o.g));
    used.forEach((k2) => {
      let svg = GRAPHICS[k2]; if (!svg) return;
      const yel = /class="it[^"]*\by\b/.test(svg), vb = (svg.match(/viewBox="([^"]+)"/)?.[1] ?? '0 0 100 100').split(/\s+/).map(Number);
      svg = svg.replace(/<svg[^>]*>/, () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.join(' ')}" width="${vb[2] * 3}" height="${vb[3] * 3}"><style>*{fill:none;stroke:${yel ? BALL : INK};stroke-width:${yel ? 2.4 : 1.8}px;stroke-linecap:round;stroke-linejoin:round}.f{fill:${INK};stroke:none}.fy{fill:${BALL};stroke:none}text{stroke:none;fill:${INK}}</style>`);
      const im = new Image(); left++; im.onload = im.onerror = one; im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      GIMG[k2] = { im, w: vb[2], h: vb[3], yel };
    });
    if (!left) loading.delete(key);
  }
  const sigPath = (seed: number, w: number) => Array.from({ length: 61 }, (_, i): V2 => { const t = i / 60; return [t * w, Math.sin(t * 22 + seed) * 9 * (1 - t * .4) + Math.sin(t * 7 + seed * 2) * 6 - (t < .15 ? (.15 - t) * 60 : 0)]; });
  const spaced = (s: string, n = 1) => s.split('').join(String.fromCharCode(8202).repeat(n));
  function* drawEditorial() {
    const dark = DARK;
    for (const [ix, o] of Array.from(IT.entries())) {
      if (!o.P) continue; const c = cam(...o.P); if (c[2] < 80) continue;
      const sp = pj(c), sc = o.d / c[2] * (o.sw ?? 1), fog = Math.max(.35, Math.min(1, 1 - (c[2] - 1400) / 3600));
      g.save(); g.translate(sp[0], sp[1]); g.rotate(o.rot ?? 0); g.scale(sc, sc);
      if (o.t === 'g') { const q = GIMG[o.g]; if (q?.im.complete && q.im.naturalWidth) { const w = o.px, h = w * q.h / q.w; g.globalAlpha = (q.yel ? .5 : .3) * fog; g.drawImage(q.im, -w / 2, -h / 2, w, h); } }
      else if (o.t === 'note') {
        const w = o.px, h = w * .46;
        g.globalAlpha = .07 * fog; g.fillStyle = '#000'; g.fillRect(-w / 2 + 4, -h / 2 + 6, w, h);
        g.globalAlpha = (dark ? .5 : .75) * fog; g.fillStyle = dark ? '#2a2824' : '#FBF8F2'; g.beginPath(); g.moveTo(-w / 2, -h / 2);
        for (let i = 1; i <= 6; i++) g.lineTo(-w / 2 + w * i / 6, -h / 2 + (hsh(ix * 9 + i) - .5) * 3);
        g.lineTo(w / 2, h / 2); for (let i = 5; i >= 0; i--) g.lineTo(-w / 2 + w * i / 6, h / 2 + (hsh(ix * 7 + i) - .5) * 3);
        g.closePath(); g.fill();
        g.globalAlpha = .55 * fog; g.fillStyle = dark ? '#6b6455' : '#E9DDB8'; g.save(); g.rotate(-.05); g.fillRect(-w * .17, -h / 2 - 7, w * .34, 13); g.restore();
        g.globalAlpha = .5 * fog; g.fillStyle = INK; g.font = `600 ${w * .055}px ${BODY}`; g.fillText(spaced(o.a.toUpperCase()), -w / 2 + w * .08, -h / 2 + h * .32);
        g.globalAlpha = .62 * fog; g.font = `${w * .1}px ${MARKER}`; g.fillText(o.b, -w / 2 + w * .08, -h / 2 + h * .72, w * .86);
      }
      else if (o.t === 'pen') {
        g.globalAlpha = (o.al ?? .32) * fog; g.fillStyle = INK; g.font = `${o.px}px ${MARKER}`; g.fillText(o.s, 0, 0);
        const tw = g.measureText(o.s).width; g.globalAlpha = (o.al ? o.al * .6 : .18) * fog; g.strokeStyle = INK; g.lineWidth = 1 / sc; g.beginPath(); penLine(0, o.px * .35, tw * .9, o.px * .4, ix, 1); g.stroke();
      }
      else if (o.t === 'cap') {
        g.globalAlpha = .38 * fog; g.fillStyle = INK; g.font = `600 ${o.px}px ${BODY}`; g.fillText(spaced(o.s, 2), o.px * 3, o.px * .35);
        g.globalAlpha = .3 * fog; g.fillRect(0, 0, o.px * 2.2, Math.max(.6, 1 / sc));
      }
      else if (o.t === 'sig') {
        const pts = sigPath(o.seed, o.px); g.globalAlpha = .3 * fog; g.strokeStyle = INK; g.lineWidth = 1.3 / sc; g.beginPath();
        pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.stroke();
        g.globalAlpha = .22 * fog; g.beginPath(); g.moveTo(-4, 16); g.quadraticCurveTo(o.px * .5, 24, o.px * 1.1, 10); g.stroke();
      }
      g.restore(); yield;
    }
  }

  /* ── self-drawing pen doodles ── */
  const DSH: Record<string, () => V2[][]> = {
    circle: () => [Array.from({ length: 30 }, (_, i): V2 => { const a = i / 27 * 6.6 - .4, r = 44 + Math.sin(i * 1.3) * 3; return [50 + Math.cos(a) * r, 50 + Math.sin(a) * r * .92]; })],
    star: () => [[[50, 4], [61, 38], [96, 38], [68, 58], [79, 94], [50, 72], [21, 94], [32, 58], [4, 38], [39, 38], [50, 4]]],
    crown: () => [[[10, 78], [16, 26], [34, 52], [50, 16], [66, 52], [84, 26], [90, 78], [10, 78]], [[16, 90], [84, 90]]],
    arrow: () => [Array.from({ length: 14 }, (_, i): V2 => { const t = i / 13; return [6 + t * 84, 70 - Math.sin(t * Math.PI) * 50]; }), [[74, 44], [90, 70], [66, 74]]],
    zig: () => [[[4, 62], [20, 36], [36, 62], [52, 36], [68, 62], [84, 36], [98, 58]]],
    spiral: () => [Array.from({ length: 40 }, (_, i): V2 => { const a = i * .42, r = 3 + i * 1.15; return [50 + Math.cos(a) * r, 50 + Math.sin(a) * r]; })],
    x: () => [[[18, 18], [82, 82]], [[82, 18], [18, 82]]],
    spark: () => [[[50, 2], [50, 34]], [[50, 66], [50, 98]], [[2, 50], [34, 50]], [[66, 50], [98, 50]], [[18, 18], [36, 36]], [[64, 64], [82, 82]], [[82, 18], [64, 36]], [[36, 64], [18, 82]]],
    tick: () => [[[8, 52], [36, 80], [94, 16]]],
    bolt: () => [[[58, 2], [24, 54], [50, 54], [38, 98], [80, 40], [52, 40], [66, 2]]],
    loop: () => [Array.from({ length: 36 }, (_, i): V2 => { const t = i / 35; return [4 + t * 92 + Math.cos(t * 18.8) * 10, 52 + Math.sin(t * 18.8) * 16]; })],
    heart: () => [Array.from({ length: 32 }, (_, i): V2 => { const a = i / 31 * 6.283, x = 16 * Math.pow(Math.sin(a), 3), y = 13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a); return [50 + x * 2.6, 46 - y * 2.6]; })],
  };
  const DK = Object.keys(DSH); let DOOD: Dood[] = [], nextD = 0;
  function spawnDood(t: number) {
    const r = Math.random, kind = DK[(r() * DK.length) | 0], yel = r() < .3;
    let O: V3, U: V3, V: V3, sz: number;
    const walls = OB.filter((o) => o.t === 'b' && o.op > .6 && o.w > 150 && o.h > 110 && !o.base && camZ - o.ze < 2600);
    if (walls.length && r() < .45) {   // on a wall face
      const o = walls[(r() * walls.length) | 0], { hw, hd, y0 } = dims(o); sz = Math.min(o.h * k * .55, hw * .7);
      const [x, z] = L2W(o, (r() - .5) * (2 * hw - sz * 1.2), hd + 1); U = [o.ca, 0, o.sa]; V = [0, 1, 0]; O = [x - U[0] * sz / 2, y0 * .5 - sz * .55, z - U[2] * sz / 2];
    } else {                            // on the ground
      sz = (110 + r() * 150) * k; const a = (r() - .5) * 1.2, x = (r() < .5 ? -1 : 1) * (250 + r() * 1100) * k, z = -(-150 + r() * 1100) * k;
      U = [Math.cos(a), 0, Math.sin(a)]; V = [-Math.sin(a), 0, Math.cos(a)]; O = [x, -1, z];
    }
    DOOD.push({ st: DSH[kind](), O, U, V, sz, t0: t, yel, seed: r() * 999 }); if (DOOD.length > 10) DOOD.shift();
  }
  function drawDood(d: Dood, t: number) {
    const age = (t - d.t0) / 1000, pr = Math.min(1, age / 1.6), fade = age > 14 ? Math.max(0, 1 - (age - 14) / 2) : 1; if (fade <= 0) return;
    let left = pr * d.st.reduce((n, s) => n + s.length - 1, 0);
    g.strokeStyle = d.yel ? BALL : INK; g.lineWidth = d.yel ? 2.4 : 1.4; g.globalAlpha = (d.yel ? .45 : .24) * fade; g.lineCap = 'round'; g.lineJoin = 'round';
    d.st.forEach((st, si) => {
      if (left <= 0) return; g.beginPath(); let started = false;
      for (let i = 0; i < st.length; i++) {
        if (i > 0 && left <= 0) break; const frac = i === 0 ? 0 : Math.min(1, left); if (i > 0) left -= 1;
        const p = i === 0 ? st[0] : [st[i - 1][0] + (st[i][0] - st[i - 1][0]) * frac, st[i - 1][1] + (st[i][1] - st[i - 1][1]) * frac];
        const wj = (hsh(d.seed + si * 17 + i) - .5) * 2.2, px = (p[0] + wj) / 100 * d.sz, py = (p[1] - wj) / 100 * d.sz;
        const c = cam(d.O[0] + d.U[0] * px + d.V[0] * py, d.O[1] + d.U[1] * px + d.V[1] * py, d.O[2] + d.U[2] * px + d.V[2] * py);
        if (c[2] < 40) { started = false; continue; }
        const sp = pj(c); if (started) g.lineTo(sp[0], sp[1]); else { g.moveTo(sp[0], sp[1]); started = true; }
      }
      g.stroke();
    });
  }

  /* ── effects: highlighter sweep, pen re-trace, glitches ── */
  let FXL: FX[] = [], nextFX = 4000, nextG = 2500;
  function spawnGlitch(t: number) {
    if (Math.random() < .55) { const c = TX.filter((o) => o.fog > .35); if (c.length) FXL.push({ k: 'tg', o: c[(Math.random() * c.length) | 0], t0: t, dur: 160 + Math.random() * 260, seed: Math.random() * 99 }); }
    else { const c = OB.filter((o) => o.op > .5 && o.t === 'b' && (o.fg || camZ - o.ze < 2200)); if (c.length) FXL.push({ k: 'sg', o: c[(Math.random() * c.length) | 0], t0: t, dur: 140 + Math.random() * 240, seed: Math.random() * 99 }); }
  }
  function spawnFX(t: number) {
    const r = Math.random(), dur = r < .55 ? 3200 : r < .9 ? 2600 : 180;
    if (r < .55) { const c = TX.filter((o) => o.fog > .3 && o.st !== 'y'); if (c.length) FXL.push({ k: 'hl', o: c[(Math.random() * c.length) | 0], t0: t, dur }); }
    else if (r < .9) { const c = OB.filter((o) => o.t === 'b' && o.op > .6 && o.w > 60 && o.h > 40); if (c.length) FXL.push({ k: 'tr', o: c[(Math.random() * c.length) | 0], e: (Math.random() * 4) | 0, t0: t, dur }); }
    else FXL.push({ k: 'gl', t0: t, dur, y: Math.random() * H * .8, h: 4 + Math.random() * 26, dx: (Math.random() - .5) * 26 });
  }
  const at = (f: ReturnType<typeof wordFrame>, u: number, v: number): V3 => [f.O[0] + f.U[0] * u + f.V[0] * v, f.O[1] + f.U[1] * u + f.V[1] * v, f.O[2] + f.U[2] * u + f.V[2] * v];
  function drawFX(t: number) {
    FXL.forEach((f) => {
      const a = (t - f.t0) / f.dur; if (a < 0 || a > 1) return;
      if (f.k === 'tg') {   // word: stepped jitter like a bad signal
        const sd = f.seed + (((t - f.t0) / 55) | 0);
        drawText(f.o, { du: (hsh(sd) - .5) * .08, dv: (hsh(sd + 1) - .5) * .03, col: BALL, a: .22, drop: .35, seed: sd });
        drawText(f.o, { du: -(hsh(sd + 2) - .3) * .05, dv: 0, col: INK, a: .1, drop: .5, seed: sd + 5, slice: (hsh(sd + 3) - .5) * .3 });
        drawText(f.o, { du: 0, dv: 0, col: INK, a: .07, drop: 0, seed: sd + 9, slice: (hsh(sd + 4) - .5) * .5 });
      } else if (f.k === 'sg') {   // piece: doubled, offset copies + a thin yellow scan
        const sd = f.seed + (((t - f.t0) / 55) | 0), o = f.o, ox = (hsh(sd) - .5) * 22 * k, oz = (hsh(sd + 1) - .5) * 12 * k, kx = o.xr, kz = o.ze;
        g.save(); o.xr += ox; o.ze += oz; drawBox(o, o.i); o.xr = kx - ox * .6; o.ze = kz; drawBox(o, o.i + 3); o.xr = kx; o.ze = kz; g.restore();
        const c = cam(o.xr, -(o.base + o.h * .5) * k, o.ze);
        if (c[2] > 40) { const sp = pj(c), w2 = F * o.w * k / c[2]; g.globalAlpha = .18; g.fillStyle = BALL; g.fillRect(sp[0] - w2 * .7 + (hsh(sd + 3) - .5) * 20, sp[1] + (hsh(sd + 4) - .5) * F * o.h * k / c[2], w2 * 1.4, 1.5); }
      } else if (f.k === 'hl') {   // highlighter sweep along a word, in its plane
        const w = wordFrame(f.o), grow = Math.min(1, a / .35), fade = a < .7 ? 1 : 1 - (a - .7) / .3, n = 12, v0 = -w.hh * .06, v1 = w.hh * .5, u1 = w.tw * grow;
        const top: V2[] = [], bot: V2[] = [];
        for (let i = 0; i <= n; i++) { const u = u1 * i / n, jt = (hsh(i + f.t0) - .5) * w.hh * .06, a1 = cam(...at(w, u, v1 + jt)), b1 = cam(...at(w, u, v0 - jt)); if (a1[2] < 40 || b1[2] < 40) return; top.push(pj(a1)); bot.push(pj(b1)); }
        g.beginPath(); top.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); for (let i = bot.length - 1; i >= 0; i--) g.lineTo(bot[i][0], bot[i][1]); g.closePath();
        g.globalAlpha = .32 * fade; g.fillStyle = BALL; g.fill();
      } else if (f.k === 'tr') {   // yellow pen re-tracing a top edge + corner
        const o = f.o, { hw, hd, y0, y1 } = dims(o), q = ([[-hw, hd], [hw, hd], [hw, -hd], [-hw, -hd]] as V2[]).map(([a2, b2]) => L2W(o, a2, b2)), i = f.e, j = (i + 1) % 4;
        const A: V3 = [q[i][0], y0, q[i][1]], B: V3 = [q[j][0], y0, q[j][1]], grow = Math.min(1, a / .4), fade = a < .6 ? 1 : 1 - (a - .6) / .4;
        g.strokeStyle = BALL; g.globalAlpha = .45 * fade * fogOf(o); g.lineCap = 'round';
        sk(A, [A[0] + (B[0] - A[0]) * grow, y0, A[2] + (B[2] - A[2]) * grow], f.t0 % 97, 2.2); sk(A, [A[0], y0 + (y1 - y0) * Math.min(1, grow * 1.4), A[2]], f.t0 % 89, 1.8);
      } else if (f.k === 'gl') {   // rare full-width line shift
        const y = f.y | 0, h = f.h | 0; g.save(); g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = .5;
        g.drawImage(cv, 0, y * dpr, W * dpr, h * dpr, f.dx * .6 * dpr, y * dpr, W * dpr, h * dpr); g.globalAlpha = .07; g.fillStyle = INK; g.fillRect(0, (y + h) * dpr, W * dpr, dpr); g.restore();
      }
    });
  }

  /* ── loop: shared clock (motion/ticker) ──
   * film lane (24 fps): the cached street is a single blit; the loop only runs while an effect
   *   (highlighter, re-trace, glitch, doodle) is moving, then sleeps until the next one is due.
   * smooth lane: the mouse / drift tilt is a CSS transform of the finished canvas — the street is
   *   never re-rendered for it (it used to redraw the whole hatched scene for seconds after every
   *   mouse move). */
  let need = true, sneed = true, dead = false, suspended = false, wasActive = false, sleepTimer = 0;
  let tx = 0, ty = 0, cx = 0, cy = 0, px = 0, py = 0;
  /** posun kamery zvenku (scroll stránky, okno O nás) — přičte se k náklonu myší */
  let ox = 0, oy = 0;
  /** prolnutí při výměně scény (setScene): předchozí snímek + čas začátku */
  const PV = document.createElement('canvas'); let xfade = 0; const XF = 700;
  /** náklon: posun plátna (podíl šířky / výšky) a zvětšení, které posun zakryje */
  const TILT_X = .022, TILT_Y = .016, TILT_SCALE = 1.04;

  const film = tick(drawFrame, { lane: 'film', awake: false });
  const tilt = tick(tiltFrame, { lane: 'smooth', awake: false });
  const wake = () => { if (dead || suspended) return; if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = 0; } film.wake(); };
  /** something about the street itself changed (size, words, fonts, pictures) — drawn sheets are stale */
  let gen = 0;
  function dirty() { gen++; need = true; sneed = true; wake(); }
  const sheetKey = () => `${gen}|${INK}|${BALL}|${PAPER}|${DARK}|${cv.width}x${cv.height}`;
  const onResize = () => { if (size()) dirty(); };
  const onMove = (e: PointerEvent) => { if (e.pointerType !== 'mouse' || still || suspended) return; tx = e.clientX / (W || 1) - .5; ty = e.clientY / (H || 1) - .5; tilt.wake(); };
  const onVis = () => { if (!document.hidden) wake(); };
  // only colours changed: no `gen` bump, a sheet drawn ahead in this tone is used as it is
  const mo = new MutationObserver(() => { readTheme(); need = true; sneed = true; wake(); });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  if (toneEl) mo.observe(toneEl, { attributes: true, attributeFilter: ['data-tone'] });
  addEventListener('resize', onResize); addEventListener('pointermove', onMove, { passive: true });
  document.addEventListener('visibilitychange', onVis);
  measure();
  document.fonts?.ready.then(() => { if (!dead) { measure(); dirty(); } });
  document.fonts?.load(`${REF}px Anton`).then(() => { if (!dead) { measure(); dirty(); } }).catch(() => {});
  document.fonts?.load(`20px 'Permanent Marker'`).then(() => { if (!dead) dirty(); }).catch(() => {});

  function tiltFrame(_t: number, dt: number) {
    if (still || suspended) return false;
    const clamp = (v: number) => Math.max(-.9, Math.min(.9, v));
    const gx = clamp(tx + ox), gy = clamp(ty + oy), f1 = follow(.05, dt), f2 = follow(.09, dt);
    cx += (gx - cx) * f1; cy += (gy - cy) * f1; px += (cx - px) * f2; py += (cy - py) * f2;
    cv.style.transform = `translate3d(${(-px * TILT_X * W).toFixed(2)}px,${(-py * TILT_Y * H).toFixed(2)}px,0) scale(${TILT_SCALE})`;
    return Math.abs(gx - px) > 2e-4 || Math.abs(gy - py) > 2e-4;
  }

  /** draws the whole street into `g`, a piece at a time (the caller may pause between pieces) */
  function* drawStreet() {
    update(); place(); TX.forEach((o) => { o.ze = o.z * k; o.xr = o.x * k; o.fog = Math.max(0, Math.min(1, 1 - (camZ - o.ze - 900) / 3400)); });
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H); g.lineCap = 'round';
    const boxes = OB.map((o, i) => { o.i = i; return o; }).filter((o) => o.op > 0);
    boxes.forEach(drawShadow); drawGround(); yield;
    for (const o of ([...boxes, ...TX] as (Piece | Word)[]).sort((a, b) => a.ze - b.ze)) {
      if ('txt' in o) drawText(o); else if (o.t === 'r') drawRamp(o, o.i); else drawBox(o, o.i);
      yield;
    }
    const ed = drawEditorial(); while (!ed.next().done) yield; g.globalAlpha = 1;
  }
  const fit = (s: Sheet) => { if (s.cv.width !== cv.width || s.cv.height !== cv.height) { s.cv.width = cv.width; s.cv.height = cv.height; } };

  /* ── drawing in slices ── */
  const ric: (fn: (d?: IdleDeadline) => void) => number = window.requestIdleCallback ? (fn) => window.requestIdleCallback(fn, { timeout: 100 }) : (fn) => window.setTimeout(fn, 16);
  const cic = (id: number) => (window.cancelIdleCallback ? window.cancelIdleCallback(id) : clearTimeout(id));
  type Colors = [ink: string, ball: string, paper: string, dark: boolean];
  let job: { key: string; on: <T>(fn: () => T) => T; steps: Generator } | null = null, idle = 0, fade = false;
  /** runs `fn` in other colours and / or on another sheet, then puts everything back */
  function withColors<T>(fn: () => T): T {
    const keep = [INK, BALL, PAPER, DARK, GIMG, g] as const;
    try { return fn(); } finally { [INK, BALL, PAPER, DARK, GIMG, g] = keep; }
  }
  function stopJob() { if (idle) cic(idle); idle = 0; job = null; }
  /** draws the street in `colors` onto the back sheet (pictures for them must be loaded) */
  function draw(colors: Colors) {
    const other = (ALT ??= sheet());
    const on = <T,>(fn: () => T) => withColors(() => { [INK, BALL, PAPER, DARK] = colors; GIMG = gimgs.get(INK + BALL) ?? {}; g = other.g; return fn(); });
    const key = on(sheetKey); if (other.key === key || job?.key === key) return;
    stopJob(); other.key = ''; fit(other);
    job = { key, on, steps: drawStreet() };
    idle = ric(step);
  }
  function step(d?: IdleDeadline) {
    idle = 0; const j = job; if (!j || !ALT) return;
    if (dead || suspended || j.on(sheetKey) !== j.key) { job = null; return; }   // size or words changed meanwhile
    const end = performance.now() + Math.min(8, Math.max(4, (d?.timeRemaining() ?? 8) - 2));
    const done = j.on(() => { for (;;) { if (j.steps.next().done) return true; if (performance.now() >= end) return false; } });
    if (!done) { idle = ric(step); return; }
    job = null; ALT.key = j.key;
    if (j.key === sheetKey()) { need = true; sneed = true; wake(); }
  }
  /** colours of the wrapper in the other tone: read from an unrendered twin of it */
  function prepareOther() {
    // the whole site is dark: both tones look the same
    if (dead || suspended || !toneEl || SH.key !== sheetKey() || document.documentElement.dataset.theme === 'dark') return;
    const twin = toneEl.cloneNode(false) as HTMLElement;
    twin.removeAttribute('id'); twin.removeAttribute('style'); twin.hidden = true; twin.style.display = 'none';
    twin.dataset.tone = toneEl.dataset.tone === 'dark' ? 'light' : 'dark';
    toneEl.after(twin);
    const colors = withColors((): Colors => {
      readColors(twin); DARK = twin.dataset.tone === 'dark'; buildGraphics();
      return [INK, BALL, PAPER, DARK];
    });
    twin.remove();
    if (!loading.has(colors[0] + colors[1])) draw(colors);   // else called again once the pictures are in
  }
  /** makes sure the sheet on screen is (or soon will be) the current one */
  function refreshSheet() {
    const key = sheetKey();
    if (SH.key !== key) {
      if (ALT?.key !== key) {
        buildGraphics(); if (!loading.has(INK + BALL)) draw([INK, BALL, PAPER, DARK]);
        return;
      }
      if (fade && SH.key && !still) { PV.width = SH.cv.width; PV.height = SH.cv.height; PV.getContext('2d')?.drawImage(SH.cv, 0, 0); xfade = performance.now(); }
      fade = false;
      const was = SH; SH = ALT; ALT = was;
      if (!toneEl) ALT.key = '', ALT.cv.width = ALT.cv.height = 0;   // not needed until the next change: give the memory back
    }
    prepareOther();
  }

  function render(t: number) {
    need = false;
    ca = 1; sa = 0; cb = Math.cos(pitch); sb = Math.sin(pitch); F = Math.max(H, W * .6) * 1.05;
    const was = SH; if (sneed) { sneed = false; refreshSheet(); }
    const fresh = SH !== was;
    const SC = SH.cv;
    g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.clearRect(0, 0, cv.width, cv.height);
    if (!SH.key) return;   // the first picture is still being drawn
    const xp = xfade ? Math.max(0, (t - xfade) / XF) : 1;
    if (xp < 1 && PV.width === cv.width && PV.height === cv.height) {
      const e = xp * xp * (3 - 2 * xp);
      g.globalAlpha = 1 - e; g.drawImage(PV, 0, 0); g.globalAlpha = e; g.drawImage(SC, 0, 0); g.globalAlpha = 1;
    } else { xfade = 0; g.drawImage(SC, 0, 0, cv.width, cv.height); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.lineCap = 'round';
    DOOD.forEach((d) => drawDood(d, t)); drawFX(t);
    g.globalAlpha = 1;
    if (fresh) opts.onDrawn?.();
  }

  function drawFrame(t: number) {
    if (dead || suspended) return false;
    if (still) { FXL = []; DOOD = []; }
    else if (life > 0) {
      if (t > nextFX) { if (gate('fx')) spawnFX(t); nextFX = t + span(1800 + Math.random() * 2600); }
      if (t > nextG) { if (gate('glitch')) { spawnGlitch(t); if (Math.random() < .3) spawnGlitch(t + 40); } nextG = t + span(700 + Math.random() * 1800); }
      if (!lite && t > nextD) { if (DOOD.length < MAX_DOOD && gate('doodle')) spawnDood(t); nextD = t + span(2200 + Math.random() * 1600); }
    }
    FXL = FXL.filter((f) => t - f.t0 < f.dur);
    DOOD = DOOD.filter((d) => t - d.t0 < 16100);
    const active = FXL.length > 0 || (xfade > 0 && t - xfade < XF) ||
      DOOD.some((d) => { const a = (t - d.t0) / 1000; return a < 1.7 || a > 14; });
    // one more frame after the last effect ends, so nothing is left half-drawn
    if (active || wasActive) need = true;
    wasActive = active;
    if (need) render(t);
    if (active || xfade) return true;   // xfade: render() may have just started a cross-fade
    // idle: sleep until the next effect or doodle fade is due (no frames at all in between)
    if (!still && life > 0) {
      let at = Math.min(nextFX, nextG, lite ? Infinity : nextD);
      DOOD.forEach((d) => { at = Math.min(at, d.t0 + 14000); });
      sleepTimer = window.setTimeout(() => { sleepTimer = 0; wake(); }, Math.max(60, at - performance.now()));
    }
    return false;
  }

  const handle = {
    suspend(v: boolean) {
      if (v === suspended) return; suspended = v;
      if (v) { film.sleep(); tilt.sleep(); if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = 0; } stopJob(); }
      else { need = true; sneed = true; wake(); }
    },
  };
  if (opts.role === 'modal') { MODAL.add(handle); BG.forEach((b) => b.suspend(true)); }
  else { BG.add(handle); if (MODAL.size) handle.suspend(true); }
  dirty();

  return {
    /** call when something outside changed the look (fonts loaded late etc.) */
    refresh: dirty,
    /** přepnutí statický snímek ↔ živá scéna (reduced-motion, rozpočet efektů) */
    setStill(v: boolean) {
      if (v === still) return; still = v;
      if (v) { tilt.sleep(); cv.style.transform = ''; tx = ty = cx = cy = px = py = 0; }
      dirty();
    },
    /** posun kamery zvenku (např. podle scrollu), −0.5…0.5 jako ukazatel myši */
    drift(x: number, y: number) { ox = x; oy = y; if (!still) tilt.wake(); },
    /** jiná slova / rozestavění ulice bez nového plátna — prolne se (okno O nás) */
    setScene(next: { words?: SceneWord[]; seed?: number }) {
      if (next.seed !== undefined && next.seed !== seedNow) { seedNow = next.seed; build(seedNow); }
      if (next.words) { TX = mkWords(next.words); measure(); }
      placedKey = ''; FXL = [];
      fade = true;   // cross-fades once the new street is drawn
      dirty();
    },
    destroy() {
      dead = true; film.stop(); tilt.stop(); if (sleepTimer) clearTimeout(sleepTimer); stopJob(); mo.disconnect();
      [SH.cv, ALT?.cv, PV].forEach((c) => { if (c) c.width = c.height = 0; });   // memory back at once, not at the next GC
      removeEventListener('resize', onResize); removeEventListener('pointermove', onMove); document.removeEventListener('visibilitychange', onVis);
      BG.delete(handle);
      if (MODAL.delete(handle) && !MODAL.size) BG.forEach((b) => b.suspend(false));
    },
  };
}
