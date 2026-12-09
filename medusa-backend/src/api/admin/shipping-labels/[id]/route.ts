import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { labelDetail } from "../../../../lib/shipping-label/view"
import { SHIPPING_LABEL_MODULE } from "../../../../modules/shipping-label"
import type ShippingLabelModuleService from "../../../../modules/shipping-label/service"

/** Jeden štítek i s PDF — pošta ho znovu nevydá, proto jde kdykoli znovu uložit. */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  const service = req.scope.resolve<ShippingLabelModuleService>(SHIPPING_LABEL_MODULE)
  res.json({ label: await labelDetail(await service.retrieveShippingLabel(req.params.id)) })
}
