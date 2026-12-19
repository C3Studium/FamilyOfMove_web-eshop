import fontkit from "@pdf-lib/fontkit"
import { degrees, PDFDocument, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib"

import { LIBERATION_BOLD_BASE64, LIBERATION_REGULAR_BASE64 } from "./label-blank/fonts"
import { OBRAZKY_STITKU, type ObrazekStitku } from "./label-blank/images"
import { A6, prvkyStitku, type PodobaStitku } from "./label-blank/layout"
import { makeSanitizer } from "./workshop-sheet"

/**
 * Prázdný štítek České pošty (stránka Štítky) — kopie `generateBlankLabelPdf`
 * z backendu (`backend/src/lib/shipping-label/blank-pdf.ts`), stejný kód pdf-lib;
 * rozložení, obrázky a písmo v `label-blank/` beze změny (jen cesty importů).
 *
 * Vstup = `PodobaStitku` (služba, odesílatel z Právních údajů, PSČ podací pošty, balíky,
 * křehké; bez adresáta). `updateMetadata: false` → bez času vzniku, bajty jsou pro stejný
 * vstup pokaždé stejné.
 */
const INK = rgb(0, 0, 0)
const NEJMENSI_PISMO = 5

const bajty = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"))

export const generateBlankLabelPdf = async (stitek: PodobaStitku): Promise<Uint8Array> => {
  const doc = await PDFDocument.create({ updateMetadata: false })
  doc.registerFontkit(fontkit)
  const regular = await doc.embedFont(bajty(LIBERATION_REGULAR_BASE64), { subset: true })
  const bold = await doc.embedFont(bajty(LIBERATION_BOLD_BASE64), { subset: true })
  const clean = makeSanitizer(regular)
  doc.setTitle("Prázdný štítek")
  doc.setAuthor("Family of Move")
  doc.setLanguage("cs-CZ")

  const obrazky = new Map<ObrazekStitku, PDFImage>()
  const obrazek = async (klic: ObrazekStitku): Promise<PDFImage> => {
    const hotovy = obrazky.get(klic) ?? (await doc.embedPng(bajty(OBRAZKY_STITKU[klic])))
    obrazky.set(klic, hotovy)
    return hotovy
  }

  const nakresli = async (page: PDFPage, index: number) => {
    for (const prvek of prvkyStitku(stitek, index)) {
      if (prvek.typ === "cara") {
        page.drawLine({
          start: { x: prvek.x1, y: prvek.y1 },
          end: { x: prvek.x2, y: prvek.y2 },
          thickness: 0.5,
          color: INK,
        })
        continue
      }
      if (prvek.typ === "obrazek") {
        page.drawImage(await obrazek(prvek.klic), { x: prvek.x, y: prvek.y, width: prvek.w, height: prvek.h })
        continue
      }
      const font: PDFFont = prvek.bold ? bold : regular
      let hodnota = clean(prvek.text)
      let size = prvek.size
      if (prvek.max) {
        const cela = font.widthOfTextAtSize(hodnota, size)
        if (cela > prvek.max) size = Math.max(NEJMENSI_PISMO, size * (prvek.max / cela))
        /* Ani nejmenší písmo nestačí → zkrátit, ať nevyjede ze štítku. */
        while (hodnota.length > 1 && font.widthOfTextAtSize(hodnota, size) > prvek.max + 0.01) {
          hodnota = hodnota.slice(0, -1)
        }
      }
      const sirka = font.widthOfTextAtSize(hodnota, size)
      const posun = prvek.zarovnani === "stred" ? sirka / 2 : prvek.zarovnani === "vpravo" ? sirka : 0
      page.drawText(hodnota, {
        x: prvek.x - posun,
        y: prvek.y,
        size,
        font,
        color: INK,
        ...(prvek.svisle ? { rotate: degrees(90) } : {}),
      })
    }
  }

  /* Na každý balík jedna strana A6 — stejně velká jako štítek pošty. */
  for (let i = 0; i < stitek.parcels.length; i++) await nakresli(doc.addPage([A6.w, A6.h]), i)
  return doc.save()
}
