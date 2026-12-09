import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  customerPhotoDeps,
  getCustomerPhoto,
  removeCustomerPhoto,
  setCustomerPhoto,
} from "../../../../../lib/customer-photo"

/**
 * Profilová fotka přihlášeného zákazníka. Vždy jen vlastní — zákazník se bere
 * z přihlášení, nikdy z požadavku. Tělo POST: `{ data: "<base64>" }`.
 */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const photo = await getCustomerPhoto(customerPhotoDeps(req.scope), req.auth_context.actor_id)
  res.json({ photo })
}

export const POST = async (
  req: AuthenticatedMedusaRequest<{ data?: unknown }>,
  res: MedusaResponse
) => {
  const photo = await setCustomerPhoto(
    customerPhotoDeps(req.scope),
    req.auth_context.actor_id,
    req.body?.data
  )
  res.json({ photo })
}

export const DELETE = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  await removeCustomerPhoto(customerPhotoDeps(req.scope), req.auth_context.actor_id)
  res.json({ photo: null })
}
