import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, MedusaError, Modules } from "@medusajs/framework/utils"
import { CUSTOMER_PHOTO_MODULE } from "../modules/customer-photo"

/**
 * Profilová fotka zákazníka — uložení, výměna a smazání.
 *
 * Prohlížeč posílá už oříznutý čtverec (512 px, JPEG), takže strop je malý.
 * Překreslením přes canvas fotka ztratí EXIF včetně polohy. Typ se pozná
 * z obsahu souboru, ne z toho, co tvrdí klient, a v úložišti se soubor nikdy
 * nejmenuje po zákazníkovi.
 */
export const CUSTOMER_PHOTO_MAX_BYTES = 1024 * 1024

/** Část služby modulu, kterou pravidla potřebují (v testu paměťová náhrada). */
export type CustomerPhotoStore = {
  listCustomerPhotos: (filters: any, config?: any) => Promise<any[]>
  createCustomerPhotos: (data: any) => Promise<any>
  updateCustomerPhotos: (data: any) => Promise<any>
  deleteCustomerPhotos: (ids: any) => Promise<any>
}

export type CustomerPhotoFiles = {
  createFiles: (data: any) => Promise<any>
  deleteFiles: (ids: any) => Promise<any>
}

export type CustomerPhotoDeps = {
  store: CustomerPhotoStore
  files: CustomerPhotoFiles
  warn?: (message: string) => void
}

export type CustomerPhotoView = { url: string; updated_at: string | Date | null }

export const customerPhotoDeps = (container: MedusaContainer): CustomerPhotoDeps => {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  return {
    store: container.resolve<CustomerPhotoStore>(CUSTOMER_PHOTO_MODULE),
    files: container.resolve(Modules.FILE) as unknown as CustomerPhotoFiles,
    warn: (message) => logger.warn(message),
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Typ obrázku podle prvních bajtů; `null` = nic z toho, co přijímáme. */
export const sniffImage = (bytes: Buffer): { mime: string; ext: string } | null => {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" }
  }
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    return { mime: "image/png", ext: "png" }
  }
  if (
    bytes.length > 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  ) {
    return { mime: "image/webp", ext: "webp" }
  }
  return null
}

const invalid = (message: string) => new MedusaError(MedusaError.Types.INVALID_DATA, message)

/** Base64 (i s předponou `data:`) → ověřené bajty a typ. */
export const decodeCustomerPhoto = (data: unknown) => {
  const raw = typeof data === "string" ? data.trim() : ""
  const payload = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw
  if (!payload) throw invalid("Vyberte prosím fotku.")

  const bytes = Buffer.from(payload, "base64")
  if (bytes.length > CUSTOMER_PHOTO_MAX_BYTES) {
    throw invalid("Fotka je příliš velká — vyberte prosím menší než 1 MB.")
  }
  const type = sniffImage(bytes)
  if (!type) throw invalid("Vyberte prosím fotku ve formátu JPG, PNG nebo WEBP.")
  return { bytes, ...type }
}

const rowOf = async (store: CustomerPhotoStore, customerId: string) => {
  const [row] = await store.listCustomerPhotos({ customer_id: customerId }, { take: 1 })
  return row ?? null
}

const viewOf = (row: any): CustomerPhotoView | null =>
  row?.url ? { url: row.url, updated_at: row.updated_at ?? null } : null

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const getCustomerPhoto = async (
  { store }: Pick<CustomerPhotoDeps, "store">,
  customerId: string
) => viewOf(await rowOf(store, customerId))

/**
 * Uloží (nebo vymění) fotku. Pořadí: nový soubor → řádek → starý soubor pryč.
 * Když zápis řádku selže, nový soubor se uklidí a stará fotka platí dál.
 */
export const setCustomerPhoto = async (
  { store, files, warn }: CustomerPhotoDeps,
  customerId: string,
  data: unknown
): Promise<CustomerPhotoView | null> => {
  const { bytes, mime, ext } = decodeCustomerPhoto(data)
  const before = await rowOf(store, customerId)
  const oldFileId: string | undefined = before?.file_id

  const uploaded = await files.createFiles([
    {
      filename: `profil.${ext}`,
      mimeType: mime,
      content: bytes.toString("base64"),
      access: "public" as const,
    },
  ])
  const file = Array.isArray(uploaded) ? uploaded[0] : uploaded

  let saved: any
  try {
    const row = { customer_id: customerId, file_id: file.id, url: file.url }
    saved = before
      ? await store.updateCustomerPhotos({ id: before.id, ...row })
      : await store.createCustomerPhotos(row)
  } catch (error) {
    await files.deleteFiles([file.id]).catch(() => undefined)
    throw error
  }

  if (oldFileId && oldFileId !== file.id) {
    await files
      .deleteFiles([oldFileId])
      .catch((error) =>
        warn?.(`[customer-photo] Starou fotku ${oldFileId} se nepodařilo smazat: ${messageOf(error)}`)
      )
  }

  return viewOf(Array.isArray(saved) ? saved[0] : saved)
}

/**
 * Smaže fotku i řádek; bez fotky nedělá nic. Napřed soubor: když úložiště
 * selže, řádek zůstane a smazání jde zopakovat — soubor se neztratí z dohledu.
 */
export const removeCustomerPhoto = async (
  { store, files }: CustomerPhotoDeps,
  customerId: string
): Promise<boolean> => {
  const row = await rowOf(store, customerId)
  if (!row) return false
  await files.deleteFiles([row.file_id])
  await store.deleteCustomerPhotos([row.id])
  return true
}
