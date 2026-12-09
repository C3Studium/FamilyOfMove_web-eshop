import { labelPerParcel } from "../cp-label-parcels"
import { nazevSouboru, type ShippingLabelInput } from "./input"

const codesOf = (label: any): string[] =>
  Array.isArray(label?.parcel_codes) ? label.parcel_codes.map(String) : []

/** Řádek seznamu — bez PDF. */
export const labelRow = (label: any) => {
  const input = (label?.data ?? {}) as ShippingLabelInput
  const codes = codesOf(label)
  return {
    id: label.id as string,
    state: label.state as "sending" | "done" | "failed" | "unknown",
    title: label.title as string,
    parcel_codes: codes,
    cod_amount: input.cod_amount ?? null,
    cod_vs: input.cod_vs ?? null,
    error: (label.error as string | null) ?? null,
    created_at: label.created_at,
    filename: nazevSouboru({ recipient: input.recipient ?? ({} as any) }, codes[0] ?? String(label.id).slice(-6)),
  }
}

/** Štítek i s PDF (a s PDF po balících, když jich je víc). */
export const labelDetail = async (label: any) => {
  const row = labelRow(label)
  const pdf: string | null = label.label_pdf_base64 ?? null
  const parts = pdf && row.parcel_codes.length > 1 ? await labelPerParcel(pdf, row.parcel_codes) : []
  return { ...row, pdf_base64: pdf, parts }
}
