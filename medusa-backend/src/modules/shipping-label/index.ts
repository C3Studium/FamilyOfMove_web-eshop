import { Module } from "@medusajs/framework/utils"
import ShippingLabelModuleService from "./service"

/** Štítky bez objednávky — viz `api/admin/shipping-labels` a `lib/shipping-label`. */
export const SHIPPING_LABEL_MODULE = "shippingLabel"

export default Module(SHIPPING_LABEL_MODULE, {
  service: ShippingLabelModuleService,
})
