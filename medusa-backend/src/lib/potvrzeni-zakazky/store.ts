import { createHash } from "node:crypto"
import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

/**
 * Uložení PDF „Potvrzení zakázky" do úložiště (R2 přes modul minio-file) pod
 * PEVNÝ klíč `orders/<order_id>/potvrzeni-zakazky.pdf` — neměnný doklad
 * k objednávce (Z11).
 *
 * Neměnnost: co jednou pod klíčem leží, se nepřepisuje. Když má nově
 * vygenerované PDF jiný otisk než to uložené (změnila se data objednávky,
 * právní údaje…), uloží se VEDLE jako `potvrzeni-zakazky-<sha256 prvních 8>.pdf`
 * a staré zůstane. Stejný otisk = nic se nenahrává, jen se vrátí adresa.
 */

export const CONFIRMATION_MIME = "application/pdf"

/** Bezpečný kus klíče z id řádku objednávky (`ordli_01J…`). */
const lineSuffix = (lineItemId?: string | null): string =>
  lineItemId ? `-${String(lineItemId).replace(/[^0-9A-Za-z_-]/g, "")}` : ""

/**
 * Pevný klíč PDF. Od 20. 10. 2026 (zakázka = položka) nese klíč id řádku
 * objednávky: `orders/<order>/potvrzeni-zakazky-<line_item_id>.pdf`; legacy
 * zakázka (celá objednávka) zůstává bez přípony, jak byla uložená.
 */
/**
 * Klasická kupní smlouva nemá řádek zakázky, ale má vlastní jméno — klíč je
 * v adrese PDF vidět, takže „potvrzeni-zakazky" u objednávky hrnků by mátlo.
 */
export const ORDER_CONFIRMATION_SLUG = "potvrzeni-objednavky"
export const COMMISSION_CONFIRMATION_SLUG = "potvrzeni-zakazky"

export const confirmationKeyFor = (
  orderId: string,
  lineItemId?: string | null,
  slug: string = COMMISSION_CONFIRMATION_SLUG
): string => `orders/${orderId}/${slug}${lineSuffix(lineItemId)}.pdf`

export const confirmationVersionKeyFor = (
  orderId: string,
  sha256: string,
  lineItemId?: string | null,
  slug: string = COMMISSION_CONFIRMATION_SLUG
): string =>
  `orders/${orderId}/${slug}${lineSuffix(lineItemId)}-${sha256.slice(0, 8)}.pdf`

export const sha256Hex = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex")

export type StoredConfirmation = {
  key: string
  url: string
  sha256: string
  /** Nahrávalo se (true), nebo už objekt se stejným obsahem existoval (false). */
  uploaded: boolean
}

/** Co o uloženém PDF ví produkční objednávka (`confirmation_pdf_*`). */
export type PreviousConfirmation = {
  key?: string | null
  url?: string | null
  sha256?: string | null
}

type FileAccess = { access?: "public" | "private" }

/**
 * Provider s nahráváním na zadaný klíč (náš `modules/minio-file`). Doklady
 * k objednávce jdou se `PRIVATE_DOC` — při nastaveném soukromém bucketu tam,
 * jinak veřejně jako dřív (lib/private-files.ts).
 */
export type FixedKeyFileProvider = {
  putObjectAtKey(key: string, bytes: Uint8Array, mimeType: string, options?: FileAccess): Promise<{ key: string; url: string }>
  objectExistsAtKey(key: string, options?: FileAccess): Promise<boolean>
  urlForKey(key: string, options?: FileAccess): string
}

/** Doklad s osobními údaji — soukromě, když je soukromý bucket nastavený. */
export const PRIVATE_DOC = { access: "private" } as const

const isFixedKeyProvider = (candidate: unknown): candidate is FixedKeyFileProvider =>
  Boolean(candidate) &&
  typeof (candidate as any).putObjectAtKey === "function" &&
  typeof (candidate as any).objectExistsAtKey === "function" &&
  typeof (candidate as any).urlForKey === "function"

/**
 * Náš provider z file modulu. Modul sám nabízí jen `createFiles` s náhodným
 * klíčem; k provideru se jde přes `getProvider()` (obal) a jeho `fileProvider_`.
 * Lokální disk v dev pevný klíč neumí → null a volající spadne na `createFiles`.
 */
export const resolveFixedKeyProvider = (container: MedusaContainer): FixedKeyFileProvider | null => {
  try {
    const fileModule = container.resolve(Modules.FILE) as any
    const wrapper = typeof fileModule?.getProvider === "function" ? fileModule.getProvider() : null
    const provider = wrapper?.fileProvider_ ?? wrapper
    return isFixedKeyProvider(provider) ? provider : null
  } catch {
    return null
  }
}

/**
 * Rozhodnutí, kam PDF uložit — čistá část (testovaná): podle otisku, toho, co
 * objednávka už má, a toho, co leží v úložišti.
 */
export const planConfirmationStorage = (input: {
  orderId: string
  sha256: string
  previous?: PreviousConfirmation | null
  fixedKeyExists: boolean
  /** Řádek objednávky (zakázka = položka); chybí u legacy zakázky. */
  lineItemId?: string | null
  /** „potvrzeni-zakazky" (výchozí) nebo „potvrzeni-objednavky". */
  slug?: string
}): { action: "reuse"; key: string } | { action: "upload"; key: string } => {
  const fixedKey = confirmationKeyFor(input.orderId, input.lineItemId, input.slug)
  const previousKey = input.previous?.key || fixedKey
  if (input.previous?.sha256 === input.sha256) {
    return { action: "reuse", key: previousKey }
  }
  if (!input.fixedKeyExists) {
    return { action: "upload", key: fixedKey }
  }
  // Pod pevným klíčem je jiné (nebo neznámé) PDF — nepřepisovat, uložit vedle.
  return {
    action: "upload",
    key: confirmationVersionKeyFor(input.orderId, input.sha256, input.lineItemId, input.slug),
  }
}

export const storeCommissionConfirmation = async (
  container: MedusaContainer,
  orderId: string,
  bytes: Uint8Array,
  previous?: PreviousConfirmation | null,
  /** Řádek objednávky, jehož zakázku PDF potvrzuje; bez něj legacy klíč bez přípony. */
  lineItemId?: string | null,
  /** Druh dokumentu — rozlišuje klíč i název souboru v úložišti. */
  slug: string = COMMISSION_CONFIRMATION_SLUG
): Promise<StoredConfirmation> => {
  const sha256 = sha256Hex(bytes)
  const provider = resolveFixedKeyProvider(container)
  const fixedKey = confirmationKeyFor(orderId, lineItemId, slug)

  if (!provider) {
    if (previous?.sha256 === sha256 && previous.url) {
      return { key: previous.key || fixedKey, url: previous.url, sha256, uploaded: false }
    }
    // Dev/lokální disk: bez pevného klíče, ale PDF k objednávce být musí.
    container
      .resolve(ContainerRegistrationKeys.LOGGER)
      .warn(
        `[potvrzení zakázky] Úložiště neumí nahrát na zadaný klíč — ukládám Potvrzení zakázky ${orderId} pod náhodným názvem.`
      )
    const fileModule = container.resolve(Modules.FILE)
    const [uploaded] = await fileModule.createFiles([
      {
        filename: `${slug}-${orderId}${lineItemId ? `-${lineItemId}` : ""}.pdf`,
        mimeType: CONFIRMATION_MIME,
        content: Buffer.from(bytes).toString("base64"),
        access: "private" as const,
      },
    ])
    return { key: (uploaded as any)?.id ?? "", url: (uploaded as any)?.url ?? "", sha256, uploaded: true }
  }

  const fixedKeyExists = await provider.objectExistsAtKey(fixedKey, PRIVATE_DOC)
  const plan = planConfirmationStorage({ orderId, sha256, previous, fixedKeyExists, lineItemId, slug })

  if (plan.action === "reuse") {
    return { key: plan.key, url: previous?.url || provider.urlForKey(plan.key, PRIVATE_DOC), sha256, uploaded: false }
  }
  // Verze vedle pevného klíče je sama o sobě idempotentní (název nese otisk).
  if (plan.key !== fixedKey && (await provider.objectExistsAtKey(plan.key, PRIVATE_DOC))) {
    return { key: plan.key, url: provider.urlForKey(plan.key, PRIVATE_DOC), sha256, uploaded: false }
  }
  const stored = await provider.putObjectAtKey(plan.key, bytes, CONFIRMATION_MIME, PRIVATE_DOC)
  return { key: stored.key, url: stored.url, sha256, uploaded: true }
}
