import fontkit from "@pdf-lib/fontkit"
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib"
import { SANSATION_BOLD_BASE64, SANSATION_REGULAR_BASE64 } from "./fonts"

/**
 * Doklady aktivit spolku (kroužky, tábory) — `document: "activity-doc"`.
 *
 * Jeden obecný vykreslovač: obsah (prezenční listina, checklist tréninku, potvrzení pro
 * pojišťovnu, doklad o zaplacení, přihláška na kroužek / tábor) skládá Rust backend
 * z bloků níž, takže nový doklad nepotřebuje nový kód storefrontu. Deterministické
 * (žádné datum „teď" — všechna data posílá backend).
 */

export type ActivityCell = string | number | null | { text: string; bold?: boolean; muted?: boolean }

export type ActivityBlock =
  | { type: "heading"; text: string }
  | { type: "text"; text: string; muted?: boolean; size?: number }
  | { type: "fields"; items: { label: string; value: string }[]; columns?: 1 | 2 | 3 }
  | {
      type: "table"
      columns: { label: string; weight?: number; align?: "left" | "right" | "center"; mark?: boolean }[]
      rows: ActivityCell[][]
      /** Políčko na odškrtnutí v prvním sloupci (prázdná buňka). */
      checkbox?: boolean
      /** Minimální výška řádku (např. 26 pro podpis). */
      row_height?: number
      zebra?: boolean
    }
  | { type: "checklist"; items: { label: string; done: boolean; meta?: string | null }[] }
  | { type: "signatures"; items: { label: string; name?: string | null }[] }
  | { type: "spacer"; size?: number }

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
const INK = hex("#16181d")
const ACCENT = hex("#e4572e")
const MUTED = hex("#636a73")
const HAIR = hex("#c9ccd1")
const HEAD_BG = hex("#eef0f3")
const ZEBRA = hex("#f7f8fa")

const MARGIN = 40
const SIZE = 9
const LEAD = 11.5
const PAD = 4.5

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
  for (const ch of value.replace(/ | /g, " ")) {
    const cp = ch.codePointAt(0) ?? 32
    if (cp === 10 || chars.has(cp)) out += ch
    else if (ch === "✓" || ch === "✔") out += "x"
    else if (ch === "–" || ch === "—") out += "-"
    else if (ch === "„" || ch === "“" || ch === "”") out += '"'
    else if (ch === "·") out += chars.has(0xb7) ? ch : "-"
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
  const landscape = input.orientation === "landscape"
  const PAGE_W = landscape ? 841.89 : 595.28
  const PAGE_H = landscape ? 595.28 : 841.89
  const CONTENT_W = PAGE_W - MARGIN * 2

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

  let page: PDFPage = doc.addPage([PAGE_W, PAGE_H])
  let y = PAGE_H - MARGIN

  const text = (value: string, x: number, size: number, opts: { bold?: boolean; color?: RGB; yy?: number } = {}) => {
    const font = opts.bold ? fonts.bold : fonts.regular
    page.drawText(safe(font, value), { x, y: opts.yy ?? y, size, font, color: opts.color ?? INK })
  }
  const newPage = () => {
    page = doc.addPage([PAGE_W, PAGE_H])
    y = PAGE_H - MARGIN
    text(`${input.title}${input.number ? ` · ${input.number}` : ""} (pokračování)`, MARGIN, 8, { color: MUTED })
    y -= 16
  }
  const need = (h: number) => {
    if (y - h < MARGIN + 18) newPage()
  }

  /* Hlavička: spolek vlevo, číslo vpravo, nadpis. */
  text(orgName.toUpperCase(), MARGIN, 8, { bold: true, color: ACCENT })
  if (input.number) {
    const w = fonts.bold.widthOfTextAtSize(safe(fonts.bold, input.number), 10)
    text(input.number, PAGE_W - MARGIN - w, 10, { bold: true })
  }
  y -= 11
  for (const line of input.org?.lines ?? []) {
    text(line, MARGIN, 7.5, { color: MUTED })
    y -= 9.5
  }
  y -= 10
  if (input.kicker) {
    text(input.kicker.toUpperCase(), MARGIN, 8, { color: MUTED, bold: true })
    y -= 18
  }
  for (const line of wrap(input.title, fonts.bold, 17, CONTENT_W)) {
    text(line, MARGIN, 17, { bold: true })
    y -= 21
  }
  for (const s of input.subtitle ?? []) {
    for (const line of wrap(s, fonts.regular, 10, CONTENT_W)) {
      text(line, MARGIN, 10, { color: MUTED })
      y -= 13
    }
  }
  y -= 8

  for (const block of input.blocks ?? []) {
    if (block.type === "spacer") {
      y -= block.size ?? 10
    } else if (block.type === "heading") {
      need(30)
      y -= 6
      text(block.text, MARGIN, 11, { bold: true })
      y -= 6
      page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.6, color: HAIR })
      y -= 14
    } else if (block.type === "text") {
      const size = block.size ?? 9.5
      for (const line of wrap(block.text, fonts.regular, size, CONTENT_W)) {
        need(size + 4)
        text(line, MARGIN, size, { color: block.muted ? MUTED : INK })
        y -= size + 3.5
      }
      y -= 4
    } else if (block.type === "fields") {
      const cols = block.columns ?? 2
      const cw = CONTENT_W / cols
      for (let i = 0; i < block.items.length; i += cols) {
        const row = block.items.slice(i, i + cols)
        const cells = row.map((f) => wrap(f.value || "—", fonts.regular, 9.5, cw - 10))
        const h = 12 + Math.max(...cells.map((c) => c.length)) * 12 + 6
        need(h)
        row.forEach((f, j) => {
          const x = MARGIN + j * cw
          text(f.label.toUpperCase(), x, 6.8, { color: MUTED, bold: true })
          cells[j].forEach((line, k) => text(line, x, 9.5, { yy: y - 12 - k * 12 }))
        })
        y -= h
      }
      y -= 2
    } else if (block.type === "checklist") {
      for (const item of block.items) {
        const lines = wrap(item.label, fonts.regular, 10, CONTENT_W - 30)
        const h = lines.length * 13 + (item.meta ? 11 : 0) + 8
        need(h)
        page.drawRectangle({ x: MARGIN, y: y - 10, width: 12, height: 12, borderColor: INK, borderWidth: 0.9 })
        if (item.done) {
          page.drawLine({ start: { x: MARGIN + 2.5, y: y - 4 }, end: { x: MARGIN + 5.5, y: y - 7.5 }, thickness: 1.4, color: INK })
          page.drawLine({ start: { x: MARGIN + 5.5, y: y - 7.5 }, end: { x: MARGIN + 10, y: y + 0.5 }, thickness: 1.4, color: INK })
        }
        lines.forEach((line, k) => text(line, MARGIN + 22, 10, { yy: y - 8 - k * 13, bold: item.done }))
        if (item.meta) text(item.meta, MARGIN + 22, 7.5, { yy: y - 8 - lines.length * 13 + 2, color: MUTED })
        y -= h
      }
      y -= 4
    } else if (block.type === "signatures") {
      need(56)
      y -= 30
      const n = Math.max(1, block.items.length)
      const w = (CONTENT_W - (n - 1) * 24) / n
      block.items.forEach((s, i) => {
        const x = MARGIN + i * (w + 24)
        page.drawLine({ start: { x, y }, end: { x: x + w, y }, thickness: 0.7, color: INK })
        text(s.label, x, 7.5, { yy: y - 10, color: MUTED })
        if (s.name) text(s.name, x, 9, { yy: y - 21 })
      })
      y -= 42
    } else if (block.type === "table") {
      const total = block.columns.reduce((sum, c) => sum + (c.weight ?? 1), 0)
      const widths = block.columns.map((c) => (CONTENT_W * (c.weight ?? 1)) / total)
      const header = () => {
        const labels = block.columns.map((c, i) => wrap(c.label.toUpperCase(), fonts.bold, 6.8, widths[i] - PAD * 2))
        const h = Math.max(...labels.map((l) => l.length)) * 8.5 + 9
        need(h + 24)
        page.drawRectangle({ x: MARGIN, y: y - h, width: CONTENT_W, height: h, color: HEAD_BG })
        let x = MARGIN
        block.columns.forEach((c, i) => {
          labels[i].forEach((line, k) => {
            const w = fonts.bold.widthOfTextAtSize(line, 6.8)
            const lx = c.align === "right" ? x + widths[i] - PAD - w : c.align === "center" || c.mark ? x + (widths[i] - w) / 2 : x + PAD
            text(line, lx, 6.8, { yy: y - 9 - k * 8.5, bold: true, color: MUTED })
          })
          x += widths[i]
        })
        y -= h
      }
      header()
      block.rows.forEach((row, r) => {
        const cells = block.columns.map((c, i) => {
          const cell = cellOf(row[i] ?? null)
          const font = cell.bold ? fonts.bold : fonts.regular
          return { cell, font, lines: c.mark ? [cell.text] : wrap(cell.text, font, SIZE, widths[i] - PAD * 2) }
        })
        const h = Math.max(block.row_height ?? 18, Math.max(...cells.map((c) => c.lines.length)) * LEAD + PAD * 2)
        if (y - h < MARGIN + 18) {
          newPage()
          header()
        }
        if (block.zebra && r % 2 === 1) page.drawRectangle({ x: MARGIN, y: y - h, width: CONTENT_W, height: h, color: ZEBRA })
        let x = MARGIN
        cells.forEach(({ cell, font, lines }, i) => {
          const c = block.columns[i]
          if (c.mark) {
            const cx = x + widths[i] / 2
            const cy = y - h / 2
            const v = cell.text.trim().toUpperCase()
            if (v === "P" || v === "X" || v === "✓") {
              page.drawLine({ start: { x: cx - 3.5, y: cy + 0.5 }, end: { x: cx - 1, y: cy - 2.5 }, thickness: 1.3, color: INK })
              page.drawLine({ start: { x: cx - 1, y: cy - 2.5 }, end: { x: cx + 4, y: cy + 4 }, thickness: 1.3, color: INK })
            } else if (v) {
              const w = fonts.bold.widthOfTextAtSize(safe(fonts.bold, v), 8.5)
              text(v, cx - w / 2, 8.5, { yy: cy - 3, bold: true, color: v === "A" ? ACCENT : MUTED })
            }
          } else {
            lines.forEach((line, k) => {
              const w = font.widthOfTextAtSize(line, SIZE)
              const lx = c.align === "right" ? x + widths[i] - PAD - w : c.align === "center" ? x + (widths[i] - w) / 2 : x + PAD
              text(line, lx, SIZE, { yy: y - PAD - SIZE + 1 - k * LEAD, bold: cell.bold, color: cell.muted ? MUTED : INK })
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
    need(16)
    text(input.legend, MARGIN, 7.5, { color: MUTED })
    y -= 12
  }

  const pages = doc.getPages()
  pages.forEach((p, index) => {
    const label = `Strana ${index + 1} z ${pages.length}`
    p.drawText(label, { x: PAGE_W - MARGIN - fonts.regular.widthOfTextAtSize(label, 7.5), y: MARGIN - 20, size: 7.5, font: fonts.regular, color: MUTED })
    if (input.footer) p.drawText(safe(fonts.regular, input.footer), { x: MARGIN, y: MARGIN - 20, size: 7.5, font: fonts.regular, color: MUTED })
  })

  return doc.save({ useObjectStreams: false })
}
