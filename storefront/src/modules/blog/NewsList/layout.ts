/**
 * Rozložení bloků výpisu aktualit — port `layout()` z prototypu 02-aktuality.
 *
 * Čistá funkce (bez DOM): běží na serveru pro první vykreslení (referenční
 * šířka 1440 px, převedená na `vw`, takže desktop sedí hned bez JS) a na
 * klientu při každé změně šířky (px, i pro tablety, kde už neplatí lineární
 * měřítko).
 *
 * Dva režimy, stejně jako prototyp:
 * - `stack` (telefon): bloky pod sebou, střídavě vlevo a vpravo. Tohle umí
 *   i samotné CSS, JS jen dopočítá velikosti písma.
 * - `sky` (tablet a výš): 12 sloupců; každý blok dopadne na nejnižší bod
 *   sloupců, přes které se táhne (panorama), takže se řady zaklesnou do sebe
 *   a mezery zůstanou stejné — rozházené, ale nikdy rozsypané.
 *
 * Druh bloku: `wide` (text vedle fotky), `tall` (fotka nahoře), `cta-top`
 * (tlačítko nahoře, fotka dole). Druh se střídá po dvojicích jako v prototypu.
 */

export type CardKind = "wide" | "tall" | "cta-top"
export type LayoutMode = "stack" | "sky"

export type CardBox = {
  x: number
  y: number
  w: number
  h: number
  /** Vnitřní odsazení a mezera bloku. */
  pad: number
  gap: number
  /** Velikost nadpisu (dál ho může zmenšit dorovnání textu). */
  fs: number
  /** Datum akce na fotce. */
  stampFs: number
  ctaFs: number
  ctaPadY: number
  ctaPadX: number
  /** Ukázat výtah? (jen široké bloky, které jsou dost vysoké) */
  ex: boolean
}

export type WordBox = { left: number; top: number; fs: number }

export type SectionLayout = { h: number; word: WordBox | null; cards: CardBox[] }

export type Layout = {
  mode: LayoutMode
  W: number
  k: number
  pad: number
  gut: number
  sections: SectionLayout[]
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))

/** Druh bloku j v sekci o n blocích (prototyp `build()`). */
export function cardKind(j: number, n: number): CardKind {
  const row = j >> 1
  const last = j === n - 1 && j % 2 === 0
  if (last || j % 2 === row % 2) return "wide"
  return row % 4 < 2 ? "tall" : "cta-top"
}

/**
 * @param W      šířka plochy (px)
 * @param counts počet bloků v sekcích (první sekce = úvod s nadpisem)
 * @param mode   `stack` | `sky`
 * @param edge   nejmenší odstup širokých (vodorovných) bloků od kraje plochy (px);
 *               na tabletu 40, bloky na výšku drží sloupce dál
 */
export function computeLayout(W: number, counts: number[], mode: LayoutMode, edge = 0): Layout {
  const mobile = mode === "stack"
  const k = mobile ? 1 : Math.min(W, 1920) / 1440

  const inner = (kind: CardKind, w: number, h: number): Omit<CardBox, "x" | "y" | "w" | "h"> => {
    const pad = mobile ? 14 : 18 * k
    const wide = kind === "wide"
    const colW = wide ? w * 0.44 : w - 2 * pad
    const fs = clamp(colW * (wide ? 0.105 : 0.12), mobile ? 20 : 16 * k + 4, mobile ? 30 : 44 * k)
    return {
      pad,
      gap: mobile ? 12 : 16 * k,
      fs,
      stampFs: clamp((wide ? w * 0.52 : w) * 0.13, 24, 48 * Math.max(0.8, k)),
      ctaFs: mobile ? 13 : Math.max(11, 14 * k),
      ctaPadY: mobile ? 10 : 12 * k,
      ctaPadX: mobile ? 16 : 20 * k,
      ex: wide && h > (mobile ? 170 : 200 * k),
    }
  }

  if (mobile) {
    const pad = 12
    const fsW = W * 0.215
    const sections = counts.map((n, si) => {
      let y = si === 0 ? 10 + fsW * 0.86 : 24
      const word: WordBox | null = si === 0 ? { left: -4, top: 6, fs: fsW } : null
      const cards: CardBox[] = []
      for (let i = 0; i < n; i++) {
        const kind = cardKind(i, n)
        const v = kind !== "wide"
        const w = Math.round(W * (v ? 0.7 : 0.83))
        const h = v ? Math.round(w * 1.24) : Math.round(w * 0.6)
        cards.push({ x: i % 2 ? W - w - pad : pad, y, w, h, ...inner(kind, w, h) })
        y += h + 44
      }
      let tail: WordBox | null = word
      if (si === 1) {
        tail = { left: -4, top: y, fs: fsW }
        y += fsW * 1.05
      }
      return { h: y + 30, word: tail, cards }
    })
    return { mode, W, k, pad, gut: 12, sections }
  }

  const pad = Math.max(20, 28 * k)
  const gut = Math.max(16, 24 * k)
  const cw = (W - 2 * pad - gut * 11) / 12
  const colX = (i: number) => pad + i * (cw + gut)
  const span = (n: number) => n * cw + (n - 1) * gut
  const vgap = Math.max(36, 52 * k)
  const stag = Math.max(24, 44 * k)
  const fsW = Math.min((W - 2 * pad) / 4.7, 250 * k)

  const sections = counts.map((n, si) => {
    const sky = new Array<number>(12).fill(si === 0 ? 10 * k + fsW * 0.74 : 30 * k)
    let word: WordBox | null = si === 0 ? { left: pad - 4, top: 10 * k, fs: fsW } : null
    const cards: CardBox[] = []
    for (let j = 0; j < n; j++) {
      const row = j >> 1
      const kind = cardKind(j, n)
      const single = j === n - 1 && j % 2 === 0
      let a: number
      let c: number
      if (single) {
        a = 2
        c = 8
      } else if (kind === "wide") {
        a = row % 2 ? 5 : 0
        c = 7
      } else {
        a = row % 2 ? 0 : 8
        c = 4
      }
      const left = kind === "wide" ? Math.max(colX(a), edge) : colX(a)
      const right = kind === "wide" ? Math.min(colX(a) + span(c), W - edge) : colX(a) + span(c)
      const w = right - left
      const h = kind === "wide" ? Math.round(clamp(w * 0.44, 260, 420 * k)) : Math.round(w * 1.24)
      const y =
        Math.max(...sky.slice(a, a + c)) +
        (j === 0 && si === 0 ? 0 : vgap) +
        (kind !== "wide" && j % 2 ? stag : 0)
      cards.push({ x: left, y, w, h, ...inner(kind, w, h) })
      for (let i = a; i < a + c; i++) sky[i] = y + h
    }
    let bottom = Math.max(...sky)
    if (si === 1) {
      word = { left: pad - 4, top: bottom + 30 * k, fs: fsW }
      bottom += 30 * k + fsW * 0.95
    }
    return { h: bottom + 50 * k, word, cards }
  })
  return { mode, W, k, pad, gut, sections }
}

/** Referenční šířka pro první vykreslení (desktop prototypu). */
export const REF_W = 1440

/**
 * px → délka CSS: `px` na klientu, `vw` (podíl referenční šířky) na serveru.
 *
 * Ne `cqw`: dotazy na kontejner zapínají `contain: layout`, a ten by z plochy
 * udělal vlastní vrstvu i obal pro `position: fixed` — plátno se světlem
 * po mřížce musí ležet MEZI pozadím sekcí a bloky a držet se okna.
 */
export const unit = (v: number, ref: boolean) =>
  ref ? `${((v / REF_W) * 100).toFixed(3)}vw` : `${v.toFixed(2)}px`
