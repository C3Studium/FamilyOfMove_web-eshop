import { listProducts } from "@lib/data/products"

/**
 * Název výrobku pro předmět dotazu (`?produkt=<handle>`). Bez backendu, nebo
 * když výrobek neexistuje, `null` — formulář pak ukáže handle.
 */
export async function productTitle(
  countryCode: string,
  handle: string | undefined | null
): Promise<string | null> {
  if (!handle) return null
  try {
    const { response } = await listProducts({
      countryCode,
      queryParams: { handle, limit: 1, fields: "title,handle" },
    })
    return response.products[0]?.title ?? null
  } catch {
    return null
  }
}
