import { MedusaService } from "@medusajs/framework/utils"
import ShippingLabel from "./models/shipping-label"

class ShippingLabelModuleService extends MedusaService({
  ShippingLabel,
}) {}

export default ShippingLabelModuleService
