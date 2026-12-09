import { MedusaService } from "@medusajs/framework/utils"
import ConsentRecord from "./models/consent-record"

class ConsentLogModuleService extends MedusaService({
  ConsentRecord,
}) {}

export default ConsentLogModuleService
