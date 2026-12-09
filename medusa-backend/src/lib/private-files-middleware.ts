import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { PRIVATE_FILE_PATH, PRIVATE_TTL, privateStorageFromEnv, resolvePrivateUrls } from "./private-files"

/** Katalog doklady nikdy nenese — tam se odpověď ani neprochází. */
const SKIP = [
  "/store/products",
  "/store/merchant-catalog",
  "/store/product-categories",
  "/store/collections",
  "/store/regions",
]

/**
 * Middleware nad /store/*: každou adresu soukromého dokladu v JSON odpovědi
 * nahradí podepsaným odkazem s platností 24 h. Obchod tak nikdy nevrátí
 * adresu, která by fungovala navždy, a jednotlivé routy o tom nemusí vědět.
 * Bez R2_PRIVATE_BUCKET se nic nemění.
 */
export const signPrivateFilesInStoreResponses = (
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
) => {
  const path = String((req as any).path ?? req.originalUrl ?? "")
  const { signer } = privateStorageFromEnv()
  if (!signer || SKIP.some((prefix) => path.startsWith(prefix))) return next()

  const send = res.json.bind(res)
  ;(res as any).json = (body: unknown) => {
    // Levná zkouška napřed — většina odpovědí žádný doklad nemá.
    let serialized = ""
    try {
      serialized = JSON.stringify(body) ?? ""
    } catch {
      return send(body)
    }
    if (!serialized.includes(`${PRIVATE_FILE_PATH}?`)) return send(body)
    resolvePrivateUrls(body, PRIVATE_TTL.store, signer).then(
      (signed) => send(signed),
      (error) => next(error)
    )
    return res
  }
  next()
}
