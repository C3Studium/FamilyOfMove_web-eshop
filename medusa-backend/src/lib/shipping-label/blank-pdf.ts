import fontkit from "@pdf-lib/fontkit"
import { degrees, PDFDocument, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib"
import { z } from "zod"

import { LIBERATION_BOLD_BASE64, LIBERATION_REGULAR_BASE64 } from "../assets/stitek-fonts"
import { makeSanitizer } from "../workshop-sheet/pdf"
import { OBRAZKY_STITKU, type ObrazekStitku } from "./blank-images"
import { A6, prvkyStitku, type PodobaStitku } from "./blank-layout"

/**
 * Prázdný štítek České pošty: stejný jako u objednávky, ale bez adresáta
 * a bez čárového kódu. Poště se nic neposílá — tenhle soubor ani jeho trasa
 * nesmí sahat na `ceskaPostaFulfillment/client` (hlídá to test).
 */
const INK = rgb(0, 0, 0)
const NEJMENSI_PISMO = 5

export const MAX_PRAZDNYCH = 20

const VAHA = "Váha balíku musí být mezi 0 a 50 kg."

/** Co si majitelka na štítek vybere. Nic není povinné — prázdné se nevytiskne. */
export const BlankLabelSchema = z.object({
  service: z.enum(["DR", "NB"]).default("DR"),
  parcels: z
    .array(
      z.object({
        weight_kg: z.coerce
          .number()
          .positive({ message: VAHA })
          .max(50, { message: VAHA })
          .optional()
          .nullable()
          .transform((v) => v ?? null),
        size: z
          .enum(["S", "M", "L", "XL"])
          .optional()
          .nullable()
          .transform((v) => v ?? null),
      })
    )
    .min(1)
    .max(MAX_PRAZDNYCH, { message: `Najednou jde vytvořit nejvýš ${MAX_PRAZDNYCH} štítků.` }),
  fragile: z.boolean().default(false),
})

export type BlankLabelInput = z.infer<typeof BlankLabelSchema>

export const nazevPrazdneho = (input: Pick<BlankLabelInput, "service" | "parcels">): string =>
  [
    "Prazdny-stitek",
    input.service === "NB" ? "Balikovna" : "Na-adresu",
    input.parcels.length > 1 ? `${input.parcels.length}-ks` : "",
  ]
    .filter(Boolean)
    .join("-") + ".pdf"

const bajty = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"))

export const generateBlankLabelPdf = async (stitek: PodobaStitku): Promise<Uint8Array> => {
  const doc = await PDFDocument.create({ updateMetadata: false })
  doc.registerFontkit(fontkit)
  const regular = await doc.embedFont(bajty(LIBERATION_REGULAR_BASE64), { subset: true })
  const bold = await doc.embedFont(bajty(LIBERATION_BOLD_BASE64), { subset: true })
  const clean = makeSanitizer(regular)
  doc.setTitle("Prázdný štítek")
  doc.setAuthor("Demo Shop")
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
