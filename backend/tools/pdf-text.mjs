// Text PDF dokladu pro srovnání (checkout-check): pdf-lib zapisuje text jako
// `<hex glyfů> Tj` písmem Type0 s mapou ToUnicode — tady se to přeloží zpět na znaky.
// Řádek výstupu = jedno `Tj` v pořadí obsahu stránky.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const modules = [path.resolve(here, "../../backend/node_modules"), path.resolve(here, "../../../../ValeEcom-v2/backend/node_modules")].find((p) => fs.existsSync(path.join(p, ".pnpm")))
const dir = fs.readdirSync(path.join(modules, ".pnpm")).filter((d) => /^pdf-lib@/.test(d)).sort().pop()
const { PDFDocument, PDFName, PDFArray, decodePDFRawStream, PDFRawStream } = createRequire(path.join(modules, ".pnpm", dir, "node_modules/pdf-lib/package.json"))("pdf-lib")

const streamText = (s) => Buffer.from(s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents()).toString("latin1")

const cmapOf = (doc, font) => {
  const map = new Map()
  const tu = font.lookup(PDFName.of("ToUnicode"))
  if (!tu) return map
  const t = streamText(tu)
  const hexStr = (h) => String.fromCodePoint(...(h.match(/.{4}/g) ?? []).map((x) => parseInt(x, 16)))
  for (const block of t.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(parseInt(m[1], 16), hexStr(m[2]))
  for (const block of t.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const a = parseInt(m[1], 16), b = parseInt(m[2], 16), c = parseInt(m[3], 16)
      for (let i = a; i <= b; i++) map.set(i, String.fromCodePoint(c + i - a))
    }
  return map
}

export const pdfText = async (bytes) => {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false })
  const lines = []
  for (const page of doc.getPages()) {
    const fonts = page.node.Resources()?.lookup(PDFName.of("Font"))
    const maps = new Map()
    if (fonts) for (const [name, ref] of fonts.entries()) maps.set(name.asString(), cmapOf(doc, doc.context.lookup(ref)))
    const c = page.node.Contents()
    const parts = c instanceof PDFArray ? c.asArray().map((r) => doc.context.lookup(r)) : [c]
    const content = parts.map(streamText).join("\n")
    let font = null
    for (const m of content.matchAll(/(\/[^\s/]+)\s+[\d.]+\s+Tf|<([0-9A-Fa-f]*)>\s*Tj/g)) {
      if (m[1]) font = maps.get(m[1]) ?? null
      else if (font) lines.push((m[2].match(/.{4}/g) ?? []).map((g) => font.get(parseInt(g, 16)) ?? "?").join(""))
    }
  }
  return lines
}
