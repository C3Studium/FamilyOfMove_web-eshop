import { PDFDocument } from "pdf-lib"

/**
 * Jeden balík vícekusové zásilky České pošty jako samostatné PDF — kopie smyčky
 * `labelPerParcel` z backendu (`backend/src/lib/cp-label-parcels.ts`), stejný kód pdf-lib.
 *
 * ČP vrací u vícekusové zásilky jedno PDF se stránkou na balík („1/2", „2/2"); backend si
 * stránky bere po jedné (`page` od 0). Stránka mimo rozsah = chyba 400 — tím backend pozná,
 * kolik jich je. pdf-lib razítkuje čas vzniku (`/CreationDate`), takže bajty se mezi dvěma
 * vykresleními liší jen v něm — stejně jako dřív v Meduse.
 */
export type LabelParcelInput = { pdf_base64: string; page: number }

export class LabelPageOutOfRange extends Error {}

export const generateLabelParcelPdf = async (input: LabelParcelInput): Promise<Uint8Array> => {
  const source = await PDFDocument.load(Buffer.from(String(input.pdf_base64 ?? ""), "base64"))
  const total = source.getPageCount()
  const page = Number(input.page)
  if (!Number.isInteger(page) || page < 0 || page >= total) {
    throw new LabelPageOutOfRange(`Stránka ${String(input.page)} mimo rozsah štítku (${total} stran).`)
  }
  const doc = await PDFDocument.create()
  const [copied] = await doc.copyPages(source, [page])
  doc.addPage(copied)
  return doc.save()
}
