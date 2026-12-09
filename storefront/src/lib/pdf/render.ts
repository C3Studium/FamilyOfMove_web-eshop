import { generateActivityDocPdf, type ActivityDocInput } from "./activity-doc"
import { generateAttendanceSheetPdf, type AttendanceSheetInput } from "./attendance-sheet"
import { generateCommissionConfirmationPdf } from "./confirmation"
import { generateWorkshopSheetPdf } from "./workshop-sheet"
import { generateCourseInvitationPdf, type CourseInvitationInput } from "./course-invitation"
import { generateGiftVoucherPdf, generateGiftVoucherPrintPdf, type GiftVoucherPdfInput } from "./gift-voucher"
import { generateClaimProtocolPdf, type ClaimProtocolInput } from "./claim-protocol"
import type { CommissionConfirmationInput, WorkshopSheet } from "./types"
import { generateLabelParcelPdf, LabelPageOutOfRange, type LabelParcelInput } from "./label-parcel"
import { generateBlankLabelPdf } from "./label-blank"
import type { PodobaStitku } from "./label-blank/layout"

/**
 * Vykreslení PDF dokladů pro backend — `POST /api/internal/pdf/render` (5. 12. 2026).
 *
 * Stejný kód jako v Meduse (`backend/src/lib/potvrzeni-zakazky/pdf.ts`,
 * `lib/workshop-sheet/pdf.ts`, `lib/course-attendance-pdf.ts`, `lib/gift-voucher-pdf.ts`, `lib/course-invitation.ts`, `lib/reklamacni-protokol.ts`, `lib/shipping-label/blank-pdf.ts`, zkopírovaný beze změny až na cesty importů):
 * pdf-lib je deterministický (pevná data, seed názvů), takže stejný vstup dá
 * stejné bajty i stejný sha256 jako dřív v Meduse — na tom stojí neměnnost
 * Potvrzení objednávky/zakázky v úložišti (nová verze jen při jiném obsahu).
 *
 * Kontrakt (Rust backend se podle něj píše):
 *   `{ document: "confirmation" | "workshop-sheet" | "attendance-sheet" | "gift-voucher" | "gift-voucher-print" | "course-invitation" | "claim-protocol" | "label-parcel" | "label-blank", input, images?: { [url]: base64 | null },
 *      created_at?: ISO }` → 200 `application/pdf`
 * Fotky zadání stahuje backend (soukromé adresy umí podepsat jen on) a posílá je
 * v `images`; adresa, která v mapě není, se netiskne (rámeček „foto u objednávky").
 */
export type PdfRenderRequest = {
  document: "confirmation" | "workshop-sheet" | "attendance-sheet" | "gift-voucher" | "gift-voucher-print" | "course-invitation" | "claim-protocol" | "label-parcel" | "label-blank" | "activity-doc"
  input: unknown
  images?: Record<string, string | null> | null
  created_at?: string | null
}

export class PdfRenderError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const renderPdf = async (body: PdfRenderRequest): Promise<Uint8Array> => {
  if (!body || typeof body !== "object" || !body.input || typeof body.input !== "object") {
    throw new PdfRenderError(400, "Chybí `input` (objekt).")
  }
  const images = body.images && typeof body.images === "object" ? body.images : {}
  const fetchImage = async (url: string): Promise<Uint8Array | null> => {
    const b64 = images[url]
    return typeof b64 === "string" && b64 ? new Uint8Array(Buffer.from(b64, "base64")) : null
  }
  if (body.document === "activity-doc") {
    // Doklady aktivit spolku (listiny, checklist, potvrzení, přihlášky) — bloky skládá backend.
    return generateActivityDocPdf(body.input as ActivityDocInput)
  }
  if (body.document === "confirmation") {
    return generateCommissionConfirmationPdf(body.input as CommissionConfirmationInput, body.images ? { fetchImage } : {})
  }
  if (body.document === "workshop-sheet") {
    const createdAt = body.created_at ? new Date(body.created_at) : null
    return generateWorkshopSheetPdf(body.input as WorkshopSheet, {
      fetchImage: body.images ? fetchImage : undefined,
      createdAt: createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt : new Date(),
    })
  }
  if (body.document === "attendance-sheet") {
    // Prezenční listina kurzu — řádky (kdo, kolik osob, co vybrat) počítá backend.
    return generateAttendanceSheetPdf(body.input as AttendanceSheetInput)
  }
  if (body.document === "course-invitation") {
    return generateCourseInvitationPdf(body.input as CourseInvitationInput)
  }
  if (body.document === "gift-voucher") {
    return generateGiftVoucherPdf(body.input as GiftVoucherPdfInput)
  }
  if (body.document === "label-parcel") {
    // Balík vícekusové zásilky ČP: jedna stránka štítku jako samostatné PDF (`labelPerParcel`).
    try {
      return await generateLabelParcelPdf(body.input as LabelParcelInput)
    } catch (error) {
      throw new PdfRenderError(error instanceof LabelPageOutOfRange ? 404 : 400, error instanceof Error ? error.message : String(error))
    }
  }
  if (body.document === "label-blank") {
    // Prázdný štítek ČP (stránka Štítky): `PodobaStitku` bez adresáta, strana na balík.
    return generateBlankLabelPdf(body.input as PodobaStitku)
  }
  if (body.document === "gift-voucher-print") {
    return generateGiftVoucherPrintPdf(body.input as GiftVoucherPdfInput)
  }
  if (body.document === "claim-protocol") {
    // Reklamační protokol (`{ data, seller }`, data jako ISO řetězce).
    return generateClaimProtocolPdf(body.input as ClaimProtocolInput)
  }
  throw new PdfRenderError(400, `Neznámý doklad "${String(body.document)}" (confirmation | workshop-sheet | attendance-sheet | gift-voucher | gift-voucher-print | course-invitation | claim-protocol | label-parcel | label-blank).`)
}
