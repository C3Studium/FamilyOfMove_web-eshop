import fontkit from "@pdf-lib/fontkit"
import { LineCapStyle, PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib"
import { SANSATION_BOLD_BASE64, SANSATION_REGULAR_BASE64 } from "./fonts"

/**
 * Doklady aktivit spolku (kroužky, tábory) — `document: "activity-doc"`.
 *
 * Jeden obecný vykreslovač: obsah (přihláška na kroužek / tábor, list účastníka, prohlášení
 * o odchodu, stvrzenka, potvrzení pro pojišťovnu, seznam dětí, prezenční listina, checklist)
 * skládá Rust backend z bloků níž, takže nový doklad nepotřebuje nový kód storefrontu.
 * Vzhled značky Family of Move: černá, kyselá žlutá jako zvýrazňovač, papírová šedá.
 * Deterministické (žádné datum „teď" — všechna data posílá backend).
 */

export type ActivityCell = string | number | null | { text: string; bold?: boolean; muted?: boolean }

export type ActivityBlock =
  | { type: "heading"; text: string }
  | { type: "text"; text: string; muted?: boolean; size?: number; bold?: boolean }
  /** `lines`: prázdná hodnota = čára k ručnímu vyplnění (místo „—"). */
  | { type: "fields"; items: { label: string; value: string }[]; columns?: 1 | 2 | 3 | 4; lines?: boolean }
  | {
      type: "table"
      columns: { label: string; weight?: number; align?: "left" | "right" | "center"; mark?: boolean }[]
      rows: ActivityCell[][]
      /** Políčko na odškrtnutí v prvním sloupci (prázdná buňka). */
      checkbox?: boolean
      /** Minimální výška řádku (např. 26 pro podpis). */
      row_height?: number
      zebra?: boolean
      /** Doplnit prázdné očíslované řádky do tohoto počtu (seznam k tisku). */
      fill_to?: number
      /** Velikost písma buněk (výchozí 9) — hustý seznam na šířku. */
      size?: number
    }
  | { type: "checklist"; items: { label: string; done: boolean; meta?: string | null }[] }
  /** Volba se zaškrtávacími políčky v řádku: „1× týdně, středa ☐ 1× týdně, čtvrtek ☒ …". */
  | { type: "choices"; label?: string | null; items: { label: string; on: boolean }[]; note?: string | null }
  /** Drobný právní text (poučení, souhlasy). */
  | { type: "legal"; title?: string | null; paragraphs: string[] }
  /** Zvýrazněné prohlášení (žlutý pruh vlevo). */
  | { type: "notice"; text: string; bold?: boolean }
  /** Velká částka (stvrzenka). */
  | { type: "amount"; label: string; value: string; note?: string | null }
  /** `value` = předvyplněno nad čarou (datum, místo); `name` = jméno pod popiskem. */
  | { type: "signatures"; items: { label: string; name?: string | null; value?: string | null }[] }
  | { type: "spacer"; size?: number }
  /** Nová strana s vlastním nadpisem (list účastníka, prohlášení o odchodu). */
  | { type: "page"; title: string; kicker?: string | null; subtitle?: string[] | null; orientation?: "portrait" | "landscape" }

export type ActivityDocInput = {
  title: string
  kicker?: string | null
  subtitle?: string[] | null
  orientation?: "portrait" | "landscape"
  org?: { name: string; lines?: string[] | null } | null
  number?: string | null
  blocks: ActivityBlock[]
  footer?: string | null
  legend?: string | null
}

const hex = (value: string): RGB => {
  const n = parseInt(value.replace("#", ""), 16)
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255)
}
const INK = hex("#111111")
const ACID = hex("#fdf202")
const PAPER = hex("#f7f4ec")
const PAPER_DARK = hex("#efebe4")
const MUTED = hex("#5f5a52")
const HAIR = hex("#cfcac0")
const WHITE = hex("#ffffff")

const MARGIN = 40
const SIZE = 9
const PAD = 4.5

/** Značka (fom-mark.svg): cesty ve viewBoxu 14 14 228 228. */
const MARK_PATHS = [
  "M34,128 L128,34 L128,128 L222,128 L128,222 L34,128",
  "M65.33,159.33 L93.53,131.13",
  "M96.67,190.67 L128,159.33 L159.33,190.67",
]
const MARK_CURVE = "M206,112 C196,92 186,80 178,81 C160,83 140,120 128,190.67"

type Fonts = { regular: PDFFont; bold: PDFFont }

/** Znaky, které písmo nemá, nahradit (pdf-lib by jinak spadl). */
const charSets = new WeakMap<PDFFont, Set<number>>()
const safe = (font: PDFFont, value: string): string => {
  let chars = charSets.get(font)
  if (!chars) {
    chars = new Set(font.getCharacterSet())
    charSets.set(font, chars)
  }
  let out = ""
  for (const ch of String(value ?? "").replace(/ | /g, " ")) {
    const cp = ch.codePointAt(0) ?? 32
    if (cp === 10 || chars.has(cp)) out += ch
    else if (ch === "✓" || ch === "✔") out += "x"
    else if (ch === "–" || ch === "—") out += "-"
    else if (ch === "„" || ch === "“" || ch === "”") out += '"'
    else if (ch === "·") out += chars.has(0xb7) ? ch : "-"
    else if (ch === "×") out += "x"
    else if (ch === "§") out += chars.has(0xa7) ? ch : "par."
    else out += "?"
  }
  return out
}

const wrap = (value: string, font: PDFFont, size: number, width: number): string[] => {
  const lines: string[] = []
  for (const paragraph of safe(font, String(value ?? "")).split(/\n/)) {
    let line = ""
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (font.widthOfTextAtSize(next, size) <= width) {
        line = next
        continue
      }
      if (line) lines.push(line)
      line = ""
      let rest = word
      while (font.widthOfTextAtSize(rest, size) > width && rest.length > 1) {
        let cut = rest.length - 1
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > width) cut -= 1
        lines.push(rest.slice(0, cut))
        rest = rest.slice(cut)
      }
      line = rest
    }
    lines.push(line)
  }
  return lines.length ? lines : [""]
}

const cellOf = (c: ActivityCell): { text: string; bold?: boolean; muted?: boolean } =>
  c === null || c === undefined ? { text: "" } : typeof c === "object" ? c : { text: String(c) }

export const generateActivityDocPdf = async (input: ActivityDocInput): Promise<Uint8Array> => {
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  const fonts: Fonts = {
    regular: await doc.embedFont(Buffer.from(SANSATION_REGULAR_BASE64, "base64"), { subset: true }),
    bold: await doc.embedFont(Buffer.from(SANSATION_BOLD_BASE64, "base64"), { subset: true }),
  }
  const orgName = input.org?.name ?? "Family of move, z.s."
  doc.setTitle(safe(fonts.regular, input.title))
  doc.setAuthor(safe(fonts.regular, orgName))
  doc.setCreator(safe(fonts.regular, orgName))
  doc.setProducer(safe(fonts.regular, orgName))
  doc.setLanguage("cs-CZ")
  doc.setCreationDate(new Date(0))
  doc.setModificationDate(new Date(0))

  let landscape = input.orientation === "landscape"
  let PAGE_W = landscape ? 841.89 : 595.28
  let PAGE_H = landscape ? 595.28 : 841.89
  let CONTENT_W = PAGE_W - MARGIN * 2
  let pageTitle = input.title

  let page: PDFPage = doc.addPage([PAGE_W, PAGE_H])
  let y = PAGE_H - MARGIN

  const text = (value: string, x: number, size: number, opts: { bold?: boolean; color?: RGB; yy?: number } = {}) => {
    const font = opts.bold ? fonts.bold : fonts.regular
    page.drawText(safe(font, value), { x, y: opts.yy ?? y, size, font, color: opts.color ?? INK })
  }
  const width = (value: string, size: number, bold = false) => {
    const font = bold ? fonts.bold : fonts.regular
    return font.widthOfTextAtSize(safe(font, value), size)
  }

  const mark = (x: number, top: number, size: number) => {
    const scale = size / 228
    const ox = x - 14 * scale
    const oy = top + 14 * scale
    for (const d of MARK_PATHS) {
      page.drawSvgPath(d, { x: ox, y: oy, scale, borderColor: INK, borderWidth: 16 * scale, borderLineCap: LineCapStyle.Round })
    }
    page.drawSvgPath(MARK_CURVE, { x: ox, y: oy, scale, borderColor: INK, borderWidth: Math.max(0.6, 4.2 * scale), borderLineCap: LineCapStyle.Round })
    page.drawCircle({ x: ox + 128 * scale, y: oy - 190.67 * scale, size: 8 * scale, color: INK })
  }

  /** Štítek: černý obdélník, žlutý text (jako `.cardLabel` na webu). */
  const tag = (value: string, x: number, yy: number, size = 7.5) => {
    const label = value.toUpperCase()
    const w = width(label, size, true) + 12
    page.drawRectangle({ x, y: yy - 4, width: w, height: size + 7, color: INK })
    text(label, x + 6, size, { bold: true, color: ACID, yy: yy - 0.5 })
    return w
  }

  /** Zvýrazňovač pod nadpisem sekce. */
  const marker = (value: string, x: number, yy: number, size: number) => {
    const w = width(value, size, true)
    page.drawRectangle({ x: x - 3, y: yy - 2.5, width: w + 6, height: size * 0.62, color: ACID })
    text(value, x, size, { bold: true, yy })
  }

  /** Malá hlavička pokračovací / další strany. */
  const runningHead = (label: string) => {
    mark(MARGIN, PAGE_H - MARGIN + 6, 16)
    text(orgName.toUpperCase(), MARGIN + 24, 7.5, { bold: true, yy: PAGE_H - MARGIN - 6 })
    const w = width(label, 7.5)
    text(label, PAGE_W - MARGIN - w, 7.5, { color: MUTED, yy: PAGE_H - MARGIN - 6 })
    page.drawLine({ start: { x: MARGIN, y: PAGE_H - MARGIN - 14 }, end: { x: PAGE_W - MARGIN, y: PAGE_H - MARGIN - 14 }, thickness: 1.2, color: INK })
    y = PAGE_H - MARGIN - 32
  }

  const addPage = (orientation?: "portrait" | "landscape") => {
    if (orientation) {
      landscape = orientation === "landscape"
      PAGE_W = landscape ? 841.89 : 595.28
      PAGE_H = landscape ? 595.28 : 841.89
      CONTENT_W = PAGE_W - MARGIN * 2
    }
    page = doc.addPage([PAGE_W, PAGE_H])
  }
  const newPage = () => {
    addPage()
    runningHead(`${pageTitle}${input.number ? ` · ${input.number}` : ""} (pokračování)`)
  }
  const need = (h: number) => {
    if (y - h < MARGIN + 22) newPage()
  }

  const titleBlock = (kicker: string | null | undefined, title: string, subtitle: string[] | null | undefined) => {
    if (kicker) {
      tag(kicker, MARGIN, y)
      y -= 30
    }
    for (const line of wrap(title, fonts.bold, 22, CONTENT_W)) {
      text(line, MARGIN, 22, { bold: true })
      y -= 26
    }
    for (const s of subtitle ?? []) {
      if (!s) continue
      for (const line of wrap(s, fonts.regular, 10, CONTENT_W)) {
        text(line, MARGIN, 10, { color: MUTED })
        y -= 13
      }
    }
    y -= 10
  }

  /* Hlavička první strany: značka + spolek vlevo, číslo dokladu ve žlutém poli vpravo. */
  mark(MARGIN, PAGE_H - MARGIN + 4, 40)
  text(orgName.toUpperCase(), MARGIN + 52, 10.5, { bold: true, yy: PAGE_H - MARGIN - 8 })
  let hy = PAGE_H - MARGIN - 20
  for (const line of input.org?.lines ?? []) {
    text(line, MARGIN + 52, 7.5, { color: MUTED, yy: hy })
    hy -= 9.5
  }
  if (input.number) {
    const label = "Č. DOKLADU"
    const w = Math.max(width(input.number, 11, true), width(label, 6.5, true)) + 16
    const x = PAGE_W - MARGIN - w
    page.drawRectangle({ x, y: PAGE_H - MARGIN - 26, width: w, height: 30, color: ACID })
    text(label, x + 8, 6.5, { bold: true, yy: PAGE_H - MARGIN - 7 })
    text(input.number, x + 8, 11, { bold: true, yy: PAGE_H - MARGIN - 20 })
  }
  y = Math.min(hy, PAGE_H - MARGIN - 40) - 6
  page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 2, color: INK })
  y -= 26
  titleBlock(input.kicker, input.title, input.subtitle)

  let section = 0
  for (const block of input.blocks ?? []) {
    if (block.type === "spacer") {
      y -= block.size ?? 10
    } else if (block.type === "page") {
      addPage(block.orientation)
      pageTitle = block.title
      runningHead(input.number ?? "")
      y -= 8
      section = 0
      titleBlock(block.kicker, block.title, block.subtitle)
    } else if (block.type === "heading") {
      need(36)
      section += 1
      y -= 8
      const num = String(section).padStart(2, "0")
      text(num, MARGIN, 8, { bold: true, color: MUTED, yy: y + 1 })
      marker(block.text.toUpperCase(), MARGIN + 18, y, 11)
      y -= 7
      page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.6, color: INK })
      y -= 16
    } else if (block.type === "text") {
      const size = block.size ?? 9.5
      const font = block.bold ? fonts.bold : fonts.regular
      for (const line of wrap(block.text, font, size, CONTENT_W)) {
        need(size + 4)
        text(line, MARGIN, size, { color: block.muted ? MUTED : INK, bold: block.bold })
        y -= size + 3.5
      }
      y -= 4
    } else if (block.type === "legal") {
      if (block.title) {
        need(20)
        text(block.title.toUpperCase(), MARGIN, 7.5, { bold: true })
        y -= 11
      }
      for (const p of block.paragraphs) {
        for (const line of wrap(p, fonts.regular, 7.2, CONTENT_W)) {
          need(10)
          text(line, MARGIN, 7.2, { color: MUTED })
          y -= 9.2
        }
        y -= 3
      }
      y -= 4
    } else if (block.type === "notice") {
      const font = block.bold === false ? fonts.regular : fonts.bold
      const lines = wrap(block.text, font, 9.5, CONTENT_W - 24)
      const h = lines.length * 12.5 + 14
      need(h + 6)
      page.drawRectangle({ x: MARGIN, y: y - h, width: CONTENT_W, height: h, color: PAPER })
      page.drawRectangle({ x: MARGIN, y: y - h, width: 4, height: h, color: ACID })
      page.drawRectangle({ x: MARGIN + 4, y: y - h, width: 0.8, height: h, color: INK })
      lines.forEach((line, k) => text(line, MARGIN + 16, 9.5, { yy: y - 16 - k * 12.5, bold: block.bold !== false }))
      y -= h + 10
    } else if (block.type === "amount") {
      need(56)
      const h = 46
      page.drawRectangle({ x: MARGIN, y: y - h, width: CONTENT_W, height: h, color: INK })
      text(block.label.toUpperCase(), MARGIN + 14, 7.5, { bold: true, color: ACID, yy: y - 17 })
      if (block.note) text(block.note, MARGIN + 14, 8, { color: WHITE, yy: y - 32 })
      const w = width(block.value, 24, true)
      text(block.value, PAGE_W - MARGIN - 14 - w, 24, { bold: true, color: ACID, yy: y - 31 })
      y -= h + 14
    } else if (block.type === "fields") {
      const cols = block.columns ?? 2
      const gap = 14
      const cw = (CONTENT_W - gap * (cols - 1)) / cols
      for (let i = 0; i < block.items.length; i += cols) {
        const row = block.items.slice(i, i + cols)
        const cells = row.map((f) => (f.value ? wrap(f.value, fonts.regular, 10, cw - 2) : [block.lines ? "" : "—"]))
        const h = 11 + Math.max(...cells.map((c) => c.length)) * 12.5 + 10
        need(h)
        row.forEach((f, j) => {
          const x = MARGIN + j * (cw + gap)
          text(f.label.toUpperCase(), x, 6.6, { color: MUTED, bold: true })
          cells[j].forEach((line, k) => text(line, x, 10, { yy: y - 13 - k * 12.5, color: f.value ? INK : MUTED }))
          const ly = y - 13 - (cells[j].length - 1) * 12.5 - 4
          page.drawLine({ start: { x, y: ly }, end: { x: x + cw, y: ly }, thickness: 0.5, color: f.value ? HAIR : INK })
        })
        y -= h
      }
      y -= 2
    } else if (block.type === "choices") {
      const rowH = 18
      if (block.label) {
        need(rowH + 14)
        text(block.label.toUpperCase(), MARGIN, 6.6, { color: MUTED, bold: true })
        y -= 12
      }
      let x = MARGIN
      need(rowH)
      for (const it of block.items) {
        const w = 13 + 6 + width(it.label, 9.5, it.on) + 18
        if (x + w > PAGE_W - MARGIN && x > MARGIN) {
          x = MARGIN
          y -= rowH
          need(rowH)
        }
        page.drawRectangle({ x, y: y - 10, width: 12, height: 12, color: it.on ? ACID : WHITE, borderColor: INK, borderWidth: 1 })
        if (it.on) {
          page.drawLine({ start: { x: x + 2.5, y: y - 4 }, end: { x: x + 5.5, y: y - 7.5 }, thickness: 1.5, color: INK })
          page.drawLine({ start: { x: x + 5.5, y: y - 7.5 }, end: { x: x + 10, y: y + 0.5 }, thickness: 1.5, color: INK })
        }
        text(it.label, x + 19, 9.5, { yy: y - 8, bold: it.on })
        x += w
      }
      y -= rowH + 2
      if (block.note) {
        for (const line of wrap(block.note, fonts.regular, 7.5, CONTENT_W)) {
          text(line, MARGIN, 7.5, { color: MUTED })
          y -= 10
        }
      }
      y -= 4
    } else if (block.type === "checklist") {
      for (const item of block.items) {
        const lines = wrap(item.label, fonts.regular, 10, CONTENT_W - 30)
        const h = lines.length * 13 + (item.meta ? 11 : 0) + 8
        need(h)
        page.drawRectangle({ x: MARGIN, y: y - 10, width: 12, height: 12, color: item.done ? ACID : WHITE, borderColor: INK, borderWidth: 1 })
        if (item.done) {
          page.drawLine({ start: { x: MARGIN + 2.5, y: y - 4 }, end: { x: MARGIN + 5.5, y: y - 7.5 }, thickness: 1.5, color: INK })
          page.drawLine({ start: { x: MARGIN + 5.5, y: y - 7.5 }, end: { x: MARGIN + 10, y: y + 0.5 }, thickness: 1.5, color: INK })
        }
        lines.forEach((line, k) => text(line, MARGIN + 22, 10, { yy: y - 8 - k * 13, bold: item.done }))
        if (item.meta) text(item.meta, MARGIN + 22, 7.5, { yy: y - 8 - lines.length * 13 + 2, color: MUTED })
        y -= h
      }
      y -= 4
    } else if (block.type === "signatures") {
      need(64)
      y -= 36
      const n = Math.max(1, block.items.length)
      const w = (CONTENT_W - (n - 1) * 24) / n
      block.items.forEach((s, i) => {
        const x = MARGIN + i * (w + 24)
        if (s.value) text(s.value, x + 2, 10.5, { yy: y + 5 })
        page.drawLine({ start: { x, y }, end: { x: x + w, y }, thickness: 0.8, color: INK })
        text(s.label.toUpperCase(), x, 6.6, { yy: y - 10, color: MUTED, bold: true })
        if (s.name) text(s.name, x, 9, { yy: y - 21 })
      })
      y -= 42
    } else if (block.type === "table") {
      const fsz = block.size ?? SIZE
      const lead = fsz * 1.28
      const total = block.columns.reduce((sum, c) => sum + (c.weight ?? 1), 0)
      const widths = block.columns.map((c) => (CONTENT_W * (c.weight ?? 1)) / total)
      const header = () => {
        const labels = block.columns.map((c, i) => wrap(c.label.toUpperCase(), fonts.bold, 6.6, widths[i] - PAD * 2))
        const h = Math.max(...labels.map((l) => l.length)) * 8.5 + 10
        need(h + 24)
        page.drawRectangle({ x: MARGIN, y: y - h, width: CONTENT_W, height: h, color: INK })
        let x = MARGIN
        block.columns.forEach((c, i) => {
          labels[i].forEach((line, k) => {
            const w = fonts.bold.widthOfTextAtSize(line, 6.6)
            const lx = c.align === "right" ? x + widths[i] - PAD - w : c.align === "center" || c.mark ? x + (widths[i] - w) / 2 : x + PAD
            text(line, lx, 6.6, { yy: y - 10 - k * 8.5, bold: true, color: i === 0 && !block.checkbox ? ACID : WHITE })
          })
          x += widths[i]
        })
        y -= h
      }
      header()
      const rows = [...block.rows]
      while (block.fill_to && rows.length < block.fill_to) rows.push([])
      rows.forEach((row, r) => {
        const cells = block.columns.map((c, i) => {
          const cell = cellOf(row[i] ?? null)
          const font = cell.bold ? fonts.bold : fonts.regular
          return { cell, font, lines: c.mark ? [cell.text] : wrap(cell.text, font, fsz, widths[i] - PAD * 2) }
        })
        const h = Math.max(block.row_height ?? 18, Math.max(...cells.map((c) => c.lines.length)) * lead + PAD * 2)
        if (y - h < MARGIN + 22) {
          newPage()
          header()
        }
        if (block.zebra && r % 2 === 1) page.drawRectangle({ x: MARGIN, y: y - h, width: CONTENT_W, height: h, color: PAPER })
        let x = MARGIN
        cells.forEach(({ cell, font, lines }, i) => {
          const c = block.columns[i]
          if (c.mark) {
            const cx = x + widths[i] / 2
            const cy = y - h / 2
            const v = cell.text.trim().toUpperCase()
            if (v === "P" || v === "X" || v === "✓" || v === "ANO") {
              page.drawLine({ start: { x: cx - 3.5, y: cy + 0.5 }, end: { x: cx - 1, y: cy - 2.5 }, thickness: 1.4, color: INK })
              page.drawLine({ start: { x: cx - 1, y: cy - 2.5 }, end: { x: cx + 4, y: cy + 4 }, thickness: 1.4, color: INK })
            } else if (v) {
              const w = fonts.bold.widthOfTextAtSize(safe(fonts.bold, v), 8.5)
              if (v === "A") page.drawRectangle({ x: cx - w / 2 - 2.5, y: cy - 4.5, width: w + 5, height: 11, color: PAPER_DARK })
              text(v, cx - w / 2, 8.5, { yy: cy - 3, bold: true, color: v === "A" ? INK : MUTED })
            }
          } else {
            lines.forEach((line, k) => {
              const w = font.widthOfTextAtSize(line, fsz)
              const lx = c.align === "right" ? x + widths[i] - PAD - w : c.align === "center" ? x + (widths[i] - w) / 2 : x + PAD
              text(line, lx, fsz, { yy: y - PAD - fsz + 1 - k * lead, bold: cell.bold, color: cell.muted ? MUTED : INK })
            })
          }
          if (i > 0) page.drawLine({ start: { x, y }, end: { x, y: y - h }, thickness: 0.3, color: HAIR })
          x += widths[i]
        })
        if (block.checkbox) {
          page.drawRectangle({ x: MARGIN + (widths[0] - 11) / 2, y: y - h / 2 - 5.5, width: 11, height: 11, borderColor: INK, borderWidth: 0.8 })
        }
        y -= h
        page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.4, color: HAIR })
      })
      y -= 10
    }
  }

  if (input.legend) {
    for (const line of wrap(input.legend, fonts.regular, 7.5, CONTENT_W)) {
      need(12)
      text(line, MARGIN, 7.5, { color: MUTED })
      y -= 10
    }
  }

  const pages = doc.getPages()
  pages.forEach((p, index) => {
    const { width: pw } = p.getSize()
    const label = `Strana ${index + 1} z ${pages.length}`
    p.drawLine({ start: { x: MARGIN, y: MARGIN - 8 }, end: { x: pw - MARGIN, y: MARGIN - 8 }, thickness: 0.5, color: INK })
    p.drawRectangle({ x: MARGIN, y: MARGIN - 10, width: 28, height: 4, color: ACID })
    p.drawText(label, { x: pw - MARGIN - fonts.regular.widthOfTextAtSize(label, 7.5), y: MARGIN - 20, size: 7.5, font: fonts.regular, color: MUTED })
    const foot = input.footer ? `${orgName} · ${input.footer}` : orgName
    p.drawText(safe(fonts.regular, foot), { x: MARGIN, y: MARGIN - 20, size: 7.5, font: fonts.regular, color: MUTED })
  })

  return doc.save({ useObjectStreams: false })
}
