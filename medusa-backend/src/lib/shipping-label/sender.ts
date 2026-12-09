import type { MedusaContainer } from "@medusajs/framework/types"

import { getLegalFacts } from "../merchant-settings"

/** Odesílatel na prázdném štítku = Právní údaje v administraci. */
export const senderOf = async (container: MedusaContainer): Promise<{ name: string; address: string }> => {
  const { facts } = await getLegalFacts(container)
  return { name: facts["seller.name"] ?? "", address: facts["seller.address"] ?? "" }
}

/** PSČ podací pošty — totéž, které pošta tiskne na štítky objednávek („PP:"). */
export const postCodeOf = (): string => (process.env.BALIKOVNA_API_POST_CODE ?? "").trim()
