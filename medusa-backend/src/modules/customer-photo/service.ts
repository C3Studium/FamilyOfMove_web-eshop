import { MedusaService } from "@medusajs/framework/utils"
import CustomerPhoto from "./models/customer-photo"

class CustomerPhotoModuleService extends MedusaService({
  CustomerPhoto,
}) {}

export default CustomerPhotoModuleService
